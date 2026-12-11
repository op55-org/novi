import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { createSampleDatabase, sqliteDriver } from "@novi/connectors";
import {
  type AgentScope,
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
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dashboardCards, dashboards, drafts, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A new thing's draft is saved once. Its person makes a dashboard on the
 * page from it and saves it naming the draft, while their agent publishes
 * the same draft: whichever finishes the draft first stands, and the
 * other saves nothing. A page save that comes second is refused as a
 * conflict that says the draft was saved already, naming what it was saved
 * as; a publish that comes second answers what its person saved, by id
 * and link only where the token may see it now. The page save that
 * finished it, made again, is taken as before. On PGlite, and on
 * PostgreSQL, where the two really interleave.
 */

const ALL: AgentScope[] = ["data:read", "drafts:write", "content:publish"];

// The agent's publish finishes a draft through this export; set, `hold` keeps its transaction open
// after it finished one, until it settles: what lets a page's save meet it on PostgreSQL.
const publishing = vi.hoisted(() => ({ hold: null as Promise<void> | null, held: () => {} }));
vi.mock("../src/agents/drafts.ts", async (importOriginal) => {
  const module = await importOriginal<typeof import("../src/agents/drafts.ts")>();
  return {
    ...module,
    finishDraft: async (...args: Parameters<typeof module.finishDraft>) => {
      const finished = await module.finishDraft(...args);
      const hold = publishing.hold;
      if (finished && hold) {
        publishing.hold = null;
        publishing.held();
        await hold;
      }
      return finished;
    },
  };
});

for (const kind of hasPostgres ? (["pglite", "postgres"] as const) : (["pglite"] as const)) {
  describe(`a new thing's draft, saved by its person and published by its agent, on ${kind}`, () => {
    let fresh: FreshDatabase | null = null;
    let server: TestServer;
    let ana: TestClient;
    let agent: Client;
    let limited: Client;
    let team = "";
    let personal = "";
    let shop = "";
    let dir = "";

    const counted = (): StructuredQuery => ({
      type: "structured",
      version: 1,
      datasourceId: shop,
      source: { type: "table", schema: null, table: "orders" },
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    });

    const tool = async (client: Client, name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return { ok: result.isError !== true, value: structured(result) as Record<string, unknown> };
    };

    beforeAll(async () => {
      dir = mkdtempSync(join(tmpdir(), "novi-draft-once-"));
      const path = join(dir, "sample.sqlite");
      await createSampleDatabase(path, { now: Date.UTC(2026, 2, 2, 9) });
      fresh = kind === "postgres" ? await freshDatabase() : null;
      server = await createTestServer({
        ...(fresh ? { database: await fresh.open({ poolSize: 10 }) } : {}),
        engines: [{ driver: sqliteDriver(), dialect: sqlite }],
      });
      const admin = await server.setupAdmin();
      shop = (
        await admin.ok(datasourceRoutes.create, {
          body: { name: "Shop", engine: "sqlite", settings: { path }, access: "query" },
        })
      ).id;
      await server.services.jobs.runDue();
      await turnOnAgents(admin, { results: "rows" });
      ana = await server.addUser(admin, { email: "ana@example.com", name: "Ana", groupIds: [] });
      personal = (await ana.me()).user.personalCollectionId;
      agent = await connect(server, (await makeToken(ana, ALL)).secret);
      team = (
        await admin.ok(collectionRoutes.create, {
          body: { name: "Team", parentId: ROOT_COLLECTION_ID },
        })
      ).id;
      limited = await connect(
        server,
        (await makeToken(ana, ALL, { collectionIds: [team] })).secret,
      );
    }, 180_000);

    afterAll(async () => {
      await agent?.close();
      await limited?.close();
      await server?.stop();
      await fresh?.drop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    /** Has `client` draft a new dashboard of one heading; answers the draft's id. */
    async function draftDashboard(client: Client, name: string, collectionId?: string) {
      const drafted = await tool(client, "draft_dashboard", {
        name,
        cards: [{ id: newId(), tabId: null, kind: "heading", text: name, x: 0, y: 0, w: 12, h: 1 }],
        ...(collectionId ? { collectionId } : {}),
      });
      if (!drafted.ok) throw new Error(`draft_dashboard refused: ${JSON.stringify(drafted.value)}`);
      return (drafted.value as { draft: { id: string } }).draft.id;
    }

    /** The person's page: makes a dashboard, then saves it with the draft's card, naming the draft. */
    async function onThePage(name: string, draftId: string, collectionId = personal) {
      const made = await ana.ok(dashboardRoutes.create, { body: { name, collectionId } });
      return { id: made.id, saved: await savedOnThePage(made, name, draftId) };
    }

    /** The page's save of the dashboard it made, with the draft's card, naming the draft. */
    function savedOnThePage(made: { id: string; revision: number }, name: string, draftId: string) {
      return ana.call(dashboardRoutes.save, {
        params: { id: made.id },
        body: {
          revision: made.revision,
          name,
          description: null,
          parameters: [],
          tabs: [],
          cards: [
            { id: newId(), tabId: null, kind: "heading", text: name, x: 0, y: 0, w: 12, h: 1 },
          ],
          draftId,
        },
      });
    }

    /** A dashboard's revision and its cards' count, as stored. */
    async function stored(id: string) {
      const [row] = await server.services.db
        .select({ revision: dashboards.revision })
        .from(dashboards)
        .where(eq(dashboards.id, id));
      const cards = await server.services.db
        .select({ id: dashboardCards.id })
        .from(dashboardCards)
        .where(eq(dashboardCards.dashboardId, id));
      return { revision: row?.revision, cards: cards.length };
    }

    async function finishedAs(draftId: string) {
      const [row] = await server.services.db.select().from(drafts).where(eq(drafts.id, draftId));
      return row?.publishedId ?? null;
    }

    it("agent first: the page's save is refused, saying so and naming what it was saved as, and saves nothing", async () => {
      const draftId = await draftDashboard(agent, "Agent first");
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      const agents = (published.value as { published: { id: string } }).published.id;
      const page = await onThePage("Agent first, on the page", draftId);
      expect(page.saved).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "conflict",
            message:
              "This draft was saved already, as another dashboard, so nothing was saved now.",
            details: { draftSaved: true, savedAs: { kind: "dashboard", id: agents } },
          },
        },
      });
      // The page's dashboard is as it was made; the agent's stands, and finished the draft.
      expect(await stored(page.id)).toEqual({ revision: 1, cards: 0 });
      expect(await stored(agents)).toMatchObject({ cards: 1 });
      expect(await finishedAs(draftId)).toBe(agents);
    });

    it("page first: the publish saves nothing and answers what its person saved", async () => {
      const draftId = await draftDashboard(agent, "Page first");
      const page = await onThePage("Page first, on the page", draftId);
      expect(page.saved.status).toBe(200);
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      expect(published.value).toEqual({
        published: {
          kind: "dashboard",
          id: page.id,
          revision: 2,
          link: `http://novi.test/dashboard/${page.id}`,
        },
        note: "Its person saved this draft themselves; nothing was saved again.",
      });
      const byAgent = await server.services.db
        .select({ id: dashboards.id })
        .from(dashboards)
        .where(eq(dashboards.name, "Page first"));
      expect(byAgent).toEqual([]);
      // The save that finished it, made again, is taken as before.
      const again = await ana.call(dashboardRoutes.save, {
        params: { id: page.id },
        body: {
          revision: 2,
          name: "Page first, again",
          description: null,
          parameters: [],
          tabs: [],
          cards: [],
          draftId,
        },
      });
      expect(again.status).toBe(200);
      expect(await finishedAs(draftId)).toBe(page.id);
    });

    it("a new question's draft: the page's save that comes second makes no question", async () => {
      const drafted = await tool(agent, "draft_question", { name: "Counted", query: counted() });
      const draftId = (drafted.value as { draft: { id: string } }).draft.id;
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      const agents = (published.value as { published: { id: string } }).published.id;
      const page = await ana.call(questionRoutes.create, {
        body: { name: "Counted, on the page", collectionId: personal, query: counted(), draftId },
      });
      expect(page).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "conflict",
            details: { draftSaved: true, savedAs: { kind: "question", id: agents } },
          },
        },
      });
      const made = await server.services.db
        .select({ id: questions.id })
        .from(questions)
        .where(eq(questions.name, "Counted, on the page"));
      expect(made).toEqual([]);
    });

    it.runIf(kind === "postgres")(
      "agent's publish finishing it while the page's save waits on it: the page's is refused",
      async () => {
        const draftId = await draftDashboard(agent, "Held");
        const made = await ana.ok(dashboardRoutes.create, {
          body: { name: "Held, on the page", collectionId: personal },
        });
        let release = () => {};
        publishing.hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const heldNow = new Promise<void>((resolve) => {
          publishing.held = resolve;
        });
        const published = tool(agent, "publish_draft", { draftId, change: "New" });
        await heldNow;
        // The agent's transaction has finished the draft and not committed: the page's save
        // waits on the draft's row, which the database shows as a wait for a lock.
        const saved = savedOnThePage(made, "Held, on the page", draftId);
        const waiting = async () => {
          const result = await server.services.db.execute(
            sql`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          );
          const [row] = (result as unknown as { rows: { n: number }[] }).rows;
          return row?.n ?? 0;
        };
        let looks = 0;
        while ((await waiting()) === 0) {
          if (++looks > 10_000) throw new Error("The page's save never waited on the draft.");
          await new Promise((resolve) => setImmediate(resolve));
        }
        release();
        const [page, answer] = await Promise.all([saved, published]);
        const agents = (answer.value as { published: { id: string } }).published.id;
        expect(page).toMatchObject({
          status: 409,
          body: {
            error: { details: { draftSaved: true, savedAs: { kind: "dashboard", id: agents } } },
          },
        });
        expect(await stored(made.id)).toEqual({ revision: 1, cards: 0 });
        expect(await finishedAs(draftId)).toBe(agents);
      },
    );

    it("at once, ten times: one save stands each time, and the other saves nothing", async () => {
      const seen = new Set<string>();
      for (let round = 0; round < 10; round++) {
        const draftId = await draftDashboard(agent, `Raced ${round}`);
        const name = `Raced ${round}, on the page`;
        const made = await ana.ok(dashboardRoutes.create, {
          body: { name, collectionId: personal },
        });
        // The page's save and the agent's publish, the one each finishing the draft, at once;
        // which starts first turns each round. The answers hold whichever finishes it.
        const publishing = () => tool(agent, "publish_draft", { draftId, change: "New" });
        const saving = () => savedOnThePage(made, name, draftId);
        const later = <T>(start: () => Promise<T>) =>
          new Promise<void>((resolve) => setImmediate(resolve)).then(start);
        const [saved, published] =
          round % 2 === 0
            ? await Promise.all([saving(), later(publishing)])
            : await Promise.all([later(saving), publishing()]);
        const page = { id: made.id, saved };
        const answer = published.value as { published: { id: string }; note: string };
        const finished = await finishedAs(draftId);
        if (page.saved.status === 200) {
          seen.add("page");
          expect(finished).toBe(page.id);
          expect(answer).toMatchObject({
            published: { id: page.id },
            note: "Its person saved this draft themselves; nothing was saved again.",
          });
          const byAgent = await server.services.db
            .select({ id: dashboards.id })
            .from(dashboards)
            .where(eq(dashboards.name, `Raced ${round}`));
          expect(byAgent).toEqual([]);
        } else {
          seen.add("agent");
          expect(page.saved).toMatchObject({
            status: 409,
            body: { error: { details: { draftSaved: true, savedAs: { id: finished } } } },
          });
          expect(answer.published.id).toBe(finished);
          expect(await stored(page.id)).toEqual({ revision: 1, cards: 0 });
        }
      }
      expect(seen.size).toBeGreaterThan(0);
    });

    it("tells a token what its person saved only where the token may see it now", async () => {
      const draftId = await draftDashboard(limited, "Limited", team);
      const page = await onThePage("Saved in their own items", draftId);
      expect(page.saved.status).toBe(200);
      const published = await tool(limited, "publish_draft", { draftId, change: "Publish" });
      expect(published).toEqual({
        ok: true,
        value: { note: "Its person saved this draft themselves; nothing was saved again." },
      });
      expect(JSON.stringify(published.value)).not.toContain(page.id);
      // The token that may see it is told what it is.
      const own = await draftDashboard(agent, "Unlimited");
      const saved = await onThePage("Saved in their own items, too", own);
      const told = await tool(agent, "publish_draft", { draftId: own, change: "Publish" });
      expect(told.value).toMatchObject({ published: { id: saved.id } });
    });
  });
}
