import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { createSampleDatabase, sqliteDriver } from "@novi/connectors";
import {
  type AgentScope,
  AUTO_VISUALIZATION,
  call,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  newId,
  questionRoutes,
  ROOT_COLLECTION_ID,
  type StructuredQuery,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessChecker } from "../src/access/checker.ts";
import { dashboardCards, dashboards, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Where an agent publishes, decided where every save decides: in the
 * save's own transaction, under the collection tree's lock, by the token's
 * checker. A folder of the person's moved into a shared collection in the
 * instant between what a save checks first and its transaction is caught
 * by the transaction; and a publish never changes, replaces, or puts in the
 * trash what the token may not see. On PGlite, and on PostgreSQL, where
 * connections really interleave.
 */

const ALL: AgentScope[] = ["data:read", "drafts:write", "content:publish"];

for (const kind of hasPostgres ? (["pglite", "postgres"] as const) : (["pglite"] as const)) {
  describe(`publishing an agent's draft, on ${kind}`, () => {
    let fresh: FreshDatabase | null = null;
    let server: TestServer;
    let admin: TestClient;
    let analyst: TestClient;
    let colleague: TestClient;
    let agent: Client;
    let shop = "";
    let other = "";
    let dir = "";

    const counted = (datasourceId = shop): StructuredQuery => ({
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: null, table: "orders" },
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    });

    const tool = async (client: Client, name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return { ok: result.isError !== true, value: structured(result) };
    };
    const draftId = (value: Record<string, unknown>) =>
      (value as { draft: { id: string } }).draft.id;

    /**
     * Runs `during` once, right after the next decision on a collection's
     * level answers: a save's first check, before its transaction.
     */
    function inThatInstant(during: () => Promise<void>): () => void {
      const original = AccessChecker.prototype.collectionLevels;
      let done = false;
      AccessChecker.prototype.collectionLevels = async function (this: AccessChecker, ids) {
        const answer = await original.call(this, ids);
        if (!done) {
          done = true;
          await during();
        }
        return answer;
      };
      return () => {
        AccessChecker.prototype.collectionLevels = original;
      };
    }

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "novi-publish-"));
      const path = join(dir, "sample.sqlite");
      await createSampleDatabase(path, { now: Date.UTC(2026, 2, 2, 9) });
      fresh = kind === "postgres" ? await freshDatabase() : null;
      server = await createTestServer({
        ...(fresh ? { database: await fresh.open({ poolSize: 10 }) } : {}),
        engines: [{ driver: sqliteDriver(), dialect: sqlite }],
      });
      admin = await server.setupAdmin();
      // A new installation: everyone may edit the root collection, and read new sources.
      for (const name of ["Shop", "Other"]) {
        const made = await admin.ok(datasourceRoutes.create, {
          body: { name, engine: "sqlite", settings: { path }, access: "query" },
        });
        if (name === "Shop") shop = made.id;
        else other = made.id;
      }
      await server.services.jobs.runDue();
      await turnOnAgents(admin, { results: "rows" });
      analyst = await server.addUser(admin, {
        email: "ana@example.com",
        name: "Ana",
        groupIds: [],
      });
      colleague = await server.addUser(admin, {
        email: "col@example.com",
        name: "Col",
        groupIds: [],
      });
      agent = await connect(server, (await makeToken(analyst, ALL)).secret);
    }, 120_000);

    afterAll(async () => {
      await agent?.close();
      await server?.stop();
      await fresh?.drop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    /** A folder in the person's own collection, and a shared collection it can be moved into. */
    const places = async (name: string) => {
      const personal = (await analyst.me()).user.personalCollectionId;
      const shared = await admin.ok(collectionRoutes.create, {
        body: { name: `Team ${name}`, parentId: ROOT_COLLECTION_ID },
      });
      const folder = await analyst.ok(collectionRoutes.create, {
        body: { name: `Mine ${name}`, parentId: personal },
      });
      const move = () =>
        analyst.ok(collectionRoutes.move, {
          params: { id: folder.id },
          body: { revision: folder.revision, parentId: shared.id },
        });
      return { folder, move };
    };

    it("refuses replacing a question whose folder moves into a shared collection in that instant", async () => {
      const { folder, move } = await places("1");
      const question = await analyst.ok(questionRoutes.create, {
        body: { name: "Private", collectionId: folder.id, query: counted() },
      });
      const drafted = await tool(agent, "draft_question", {
        name: "Written by the agent",
        query: counted(),
        replaces: { questionId: question.id, revision: question.revision },
      });
      const restore = inThatInstant(async () => void (await move()));
      const published = await tool(agent, "publish_draft", {
        draftId: draftId(drafted.value),
        revision: question.revision,
        change: "Renamed",
      }).finally(restore);
      expect(published).toMatchObject({
        ok: false,
        value: { error: { code: "forbidden", message: expect.stringMatching(/draft's link/) } },
      });
      const [row] = await server.services.db
        .select()
        .from(questions)
        .where(eq(questions.id, question.id));
      expect(row).toMatchObject({ name: "Private", revision: question.revision });
      const seen = await colleague.ok(questionRoutes.get, { params: { id: question.id } });
      expect(seen.name).toBe("Private");
    });

    it("refuses replacing a dashboard whose folder moves into a shared collection in that instant", async () => {
      const { folder, move } = await places("2");
      const dashboard = await analyst.ok(dashboardRoutes.create, {
        body: { name: "Private board", collectionId: folder.id },
      });
      const drafted = await tool(agent, "draft_dashboard", {
        name: "Board written by the agent",
        cards: [],
        replaces: { dashboardId: dashboard.id, revision: dashboard.revision },
      });
      const restore = inThatInstant(async () => void (await move()));
      const published = await tool(agent, "publish_draft", {
        draftId: draftId(drafted.value),
        revision: dashboard.revision,
        change: "Renamed",
      }).finally(restore);
      expect(published).toMatchObject({ ok: false, value: { error: { code: "forbidden" } } });
      const [row] = await server.services.db
        .select()
        .from(dashboards)
        .where(eq(dashboards.id, dashboard.id));
      expect(row).toMatchObject({ name: "Private board", revision: dashboard.revision });
    });

    it("refuses a new question into a folder that moves into a shared collection in that instant", async () => {
      const { folder, move } = await places("3");
      const drafted = await tool(agent, "draft_question", {
        name: "New, by the agent",
        query: counted(),
        collectionId: folder.id,
      });
      const restore = inThatInstant(async () => void (await move()));
      const published = await tool(agent, "publish_draft", {
        draftId: draftId(drafted.value),
        change: "Made",
      }).finally(restore);
      expect(published).toMatchObject({ ok: false, value: { error: { code: "forbidden" } } });
      const made = await server.services.db
        .select()
        .from(questions)
        .where(eq(questions.name, "New, by the agent"));
      expect(made).toEqual([]);
      // Outside the race too: the folder is shared now.
      const again = await tool(agent, "publish_draft", {
        draftId: draftId(drafted.value),
        change: "Made",
      });
      expect(again).toMatchObject({ ok: false, value: { error: { code: "forbidden" } } });
    });

    it("publishes into the person's folder, and into a collection its token is limited to", async () => {
      const { folder } = await places("4");
      const own = await tool(agent, "draft_question", {
        name: "Mine, by the agent",
        query: counted(),
        collectionId: folder.id,
      });
      expect(
        (await tool(agent, "publish_draft", { draftId: draftId(own.value), change: "Made" })).ok,
      ).toBe(true);
      const team = await admin.ok(collectionRoutes.create, {
        body: { name: "Team 4b", parentId: ROOT_COLLECTION_ID },
      });
      const limited = await connect(
        server,
        (await makeToken(analyst, ALL, { collectionIds: [team.id] })).secret,
      );
      try {
        const there = await tool(limited, "draft_question", {
          name: "Shared, by the agent",
          query: counted(),
          collectionId: team.id,
        });
        const published = await tool(limited, "publish_draft", {
          draftId: draftId(there.value),
          change: "Made",
        });
        expect(published.ok).toBe(true);
      } finally {
        await limited.close();
      }
    });

    it("changes nothing on a dashboard that the token may not see", async () => {
      const team = await admin.ok(collectionRoutes.create, {
        body: { name: "Team 5", parentId: ROOT_COLLECTION_ID },
      });
      const dashboard = await admin.ok(dashboardRoutes.create, {
        body: { name: "Mixed board", collectionId: team.id },
      });
      const hidden = newId();
      const seen = newId();
      const [hiddenCard, seenCard] = [newId(), newId()];
      const saved = await admin.ok(dashboardRoutes.save, {
        params: { id: dashboard.id },
        body: {
          revision: dashboard.revision,
          name: "Mixed board",
          description: null,
          parameters: [],
          tabs: [],
          cards: [
            {
              id: hiddenCard,
              tabId: null,
              kind: "question",
              questionId: hidden,
              x: 0,
              y: 0,
              w: 6,
              h: 4,
            },
            {
              id: seenCard,
              tabId: null,
              kind: "question",
              questionId: seen,
              x: 6,
              y: 0,
              w: 6,
              h: 4,
            },
          ],
          questions: [
            {
              id: hidden,
              name: "Reads Other",
              description: null,
              query: counted(other),
              visualization: AUTO_VISUALIZATION,
            },
            {
              id: seen,
              name: "Reads Shop",
              description: null,
              query: counted(),
              visualization: AUTO_VISUALIZATION,
            },
          ],
        },
      });
      const limited = await connect(
        server,
        (await makeToken(analyst, ALL, { dataSourceIds: [shop], collectionIds: [team.id] })).secret,
      );
      const seenQuestion = {
        id: seen,
        name: "Reads Shop",
        description: null,
        query: counted(),
        visualization: AUTO_VISUALIZATION,
        revision: 1,
      };
      const card = (id: string, questionId: string, x: number) => ({
        id,
        tabId: null,
        kind: "question",
        questionId,
        x,
        y: 0,
        w: 6,
        h: 4,
      });
      try {
        // Dropping the card it may not see would put its question in the trash: refused.
        const dropping = await tool(limited, "draft_dashboard", {
          name: "Mixed board, tidied",
          replaces: { dashboardId: dashboard.id, revision: saved.revision },
          cards: [card(seenCard, seen, 0)],
          questions: [seenQuestion],
        });
        expect(dropping.ok).toBe(true);
        const refused = await tool(limited, "publish_draft", {
          draftId: draftId(dropping.value),
          revision: saved.revision,
          change: "Tidied",
        });
        expect(refused).toMatchObject({
          ok: false,
          value: {
            error: { code: "forbidden", message: expect.stringMatching(/draft's link/) },
            data: { reason: expect.stringMatching(/may not read/) },
          },
        });
        const [kept] = await server.services.db
          .select({ archivedAt: questions.archivedAt })
          .from(questions)
          .where(eq(questions.id, hidden));
        expect(kept?.archivedAt).toBeNull();

        // Keeping it, moved: published, and the card it may not see is as it was.
        const keeping = await tool(limited, "draft_dashboard", {
          name: "Mixed board, moved",
          replaces: { dashboardId: dashboard.id, revision: saved.revision },
          cards: [card(seenCard, seen, 0), card(hiddenCard, hidden, 12)],
          questions: [seenQuestion],
        });
        expect(keeping.ok).toBe(true);
        const published = await tool(limited, "publish_draft", {
          draftId: draftId(keeping.value),
          revision: saved.revision,
          change: "Moved",
        });
        expect(published.ok).toBe(true);
        const cards = await server.services.db
          .select({ id: dashboardCards.id, questionId: dashboardCards.questionId })
          .from(dashboardCards)
          .where(eq(dashboardCards.dashboardId, dashboard.id));
        expect(cards).toContainEqual({ id: hiddenCard, questionId: hidden });
      } finally {
        await limited.close();
      }
    });
  });
}
