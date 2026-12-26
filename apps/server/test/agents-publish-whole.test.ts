import type { Client } from "@modelcontextprotocol/client";
import { type AgentScope, dashboardRoutes, newId, questionRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboards, drafts } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { databaseLimit } from "./support/limits.ts";
import {
  type FreshDatabase,
  freshDatabase,
  hasPostgres,
  type TestSession,
  testSession,
  watch,
} from "./support/postgres.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * An agent's draft of a new dashboard is published whole or not at all:
 * the dashboard is made with its document, and the draft marked published,
 * in one transaction, so a save refused, a lock waited for too long, or a
 * connection lost leaves nothing behind, and publishing again makes one.
 * A refusal says its own reason; the words on where a token may publish
 * are kept for refusals about where it publishes and what it may not see.
 */

const ALL: AgentScope[] = ["data:read", "drafts:write", "content:publish"];

/** Where a token publishes, in its refusal's words. */
const ELSEWHERE = /^This token publishes only into the person's own collection/;

for (const kind of hasPostgres ? (["pglite", "postgres"] as const) : (["pglite"] as const)) {
  describe(`publishing a new dashboard, on ${kind}`, () => {
    let fresh: FreshDatabase | null = null;
    let session: TestSession | null = null;
    let world: World;
    let agent: Client;
    let personal = "";

    beforeAll(async () => {
      if (kind === "postgres") {
        fresh = await freshDatabase();
        session = await testSession(fresh.url);
      }
      world = await buildWorld(fresh ? { database: await fresh.open({ poolSize: 4 }) } : {});
      await turnOnAgents(world.admin);
      agent = await connect(world.server, (await makeToken(world.analyst, ALL)).secret);
      personal = (await world.analyst.me()).user.personalCollectionId;
    });
    afterAll(async () => {
      await agent?.close();
      await session?.end();
      await world?.server.stop();
      await fresh?.drop();
    });

    const tool = async (name: string, args: Record<string, unknown>) => {
      const result = await agent.callTool({ name, arguments: args });
      return { error: result.isError === true, value: structured(result) };
    };

    /** A draft of a new dashboard named `name` with a card of `questionId`. */
    async function draft(name: string, questionId: string): Promise<string> {
      const drafted = await tool("draft_dashboard", {
        name,
        cards: [{ id: newId(), tabId: null, kind: "question", questionId, x: 0, y: 0, w: 6, h: 4 }],
      });
      expect(drafted.error).toBe(false);
      return (drafted.value as { draft: { id: string } }).draft.id;
    }

    /** The dashboards named `name`, as stored. */
    const named = (name: string) =>
      world.server.services.db
        .select({ id: dashboards.id })
        .from(dashboards)
        .where(eq(dashboards.name, name));

    /** A question of the analyst's own, for a card. */
    const ownQuestion = async (name: string) =>
      world.analyst.ok(questionRoutes.create, {
        body: { name, collectionId: personal, query: world.orders() },
      });

    it("makes it with its document, once", async () => {
      const q = await ownQuestion("Card question");
      const id = await draft("Whole board", q.id);
      const first = await tool("publish_draft", { draftId: id, change: "Made" });
      expect(first.error).toBe(false);
      const again = await tool("publish_draft", { draftId: id, change: "Made" });
      expect(again.value).toMatchObject({
        note: "This draft was published already; nothing was saved again.",
      });
      const made = await named("Whole board");
      expect(made).toHaveLength(1);
      const read = await world.analyst.ok(dashboardRoutes.get, {
        params: { id: made[0]?.id ?? "" },
      });
      expect(read.revision).toBe(1);
      expect(read.cards.map((card) => (card.kind === "question" ? card.questionId : null))).toEqual(
        [q.id],
      );
    });

    it("leaves nothing when the save is refused, and says why in its own words", async () => {
      // The card's question goes to the trash before the agent publishes.
      const q = await ownQuestion("Trashed question");
      const id = await draft("Half board", q.id);
      await world.analyst.ok(questionRoutes.trash, {
        params: { id: q.id },
        body: { revision: q.revision },
      });
      for (const attempt of [1, 2]) {
        const refused = await tool("publish_draft", { draftId: id, change: "Made" });
        // Its own reason, in the words an agent is given for one: never where it may publish.
        expect({ attempt, refused }).toEqual({
          attempt,
          refused: {
            error: true,
            value: {
              error: {
                code: "invalid-request",
                message:
                  "The input is not valid. data.reason and data.problems say what to correct.",
              },
              data: {
                reason:
                  "This question is in the trash. Take its card off the dashboard to save it.",
              },
            },
          },
        });
      }
      expect(await named("Half board")).toEqual([]);
      const [row] = await world.server.services.db
        .select({ publishedAt: drafts.publishedAt, publishedId: drafts.publishedId })
        .from(drafts)
        .where(eq(drafts.id, id));
      expect(row).toEqual({ publishedAt: null, publishedId: null });
    });

    it("keeps the words on where it publishes for what it may not see", async () => {
      // A question the analyst sees now, moved where they may not see it: the seller's own items.
      const q = await ownQuestion("Moved away");
      const id = await draft("Unseen board", q.id);
      await world.admin.ok(questionRoutes.move, {
        params: { id: q.id },
        body: {
          revision: q.revision,
          collectionId: (await world.seller.me()).user.personalCollectionId,
        },
      });
      const refused = await tool("publish_draft", { draftId: id, change: "Made" });
      expect(refused.error).toBe(true);
      expect((refused.value as { error: { message: string } }).error.message).toMatch(ELSEWHERE);
      expect(await named("Unseen board")).toEqual([]);
    });

    it.skipIf(kind !== "postgres")(
      "leaves nothing when a lock it waits for after its writes is not had in time",
      async () => {
        const q = await ownQuestion("Lock question");
        const id = await draft("Locked board", q.id);
        const held = session as TestSession;
        await held.query("begin");
        // The card's question, which writing the card waits for, after the dashboard's row.
        await held.query("select 1 from questions where id = $1 for update", [q.id]);
        const restore = databaseLimit("treeLockWaitMs", 200);
        try {
          const refused = await tool("publish_draft", { draftId: id, change: "Made" });
          expect(refused.value).toMatchObject({ error: { code: "unavailable" } });
          expect(await named("Locked board")).toEqual([]);
        } finally {
          restore();
          await held.query("rollback");
        }
        expect((await tool("publish_draft", { draftId: id, change: "Made" })).error).toBe(false);
        expect(await named("Locked board")).toHaveLength(1);
      },
    );

    it.skipIf(kind !== "postgres")(
      "leaves nothing when its connection is lost after its writes",
      async () => {
        const q = await ownQuestion("Lost question");
        const id = await draft("Lost board", q.id);
        const held = session as TestSession;
        await held.query("begin");
        await held.query("select 1 from questions where id = $1 for update", [q.id]);
        try {
          const publishing = watch(tool("publish_draft", { draftId: id, change: "Made" }));
          // Once it waits to write the card, it has written the dashboard's row: end its connection.
          expect(await held.settledOrWaiting(publishing.settled, 1)).toBe(false);
          await held.query(
            "select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'",
          );
          const lost = await publishing.promise;
          expect(lost.error).toBe(true);
          expect(await named("Lost board")).toEqual([]);
        } finally {
          await held.query("rollback");
        }
        expect((await tool("publish_draft", { draftId: id, change: "Made" })).error).toBe(false);
        expect(await named("Lost board")).toHaveLength(1);
      },
    );
  });
}
