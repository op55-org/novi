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
  draftQuestionOutput,
  draftRoutes,
  MAX_DASHBOARD_BYTES,
  MAX_QUESTION_BYTES,
  newId,
  publishDraftOutput,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dashboardCards, dashboards, drafts, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import {
  type FreshDatabase,
  freshDatabase,
  hasPostgres,
  testSession,
  watch,
} from "./support/postgres.ts";
import { runEvents } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A new thing's draft is saved once. Its person makes a dashboard on the
 * page from it and saves it naming the draft, while their agent publishes
 * the same draft: whichever finishes the draft first stands, and the
 * other saves nothing. A page save that comes second is refused as a
 * conflict that says the draft was saved already, naming what it was saved
 * as; a publish that comes second answers what its person saved, by id
 * and link only where the token may see it now. The page save that
 * finished it still needs the current revision. On PGlite, and on
 * PostgreSQL, where the two really interleave.
 */

const ALL: AgentScope[] = ["data:read", "drafts:write", "content:publish"];

// Observe the completed decision, including the read of the locked draft.
const decision = vi.hoisted(() => ({ observed: (_id: string) => {} }));
vi.mock("../src/agents/drafts.ts", async (original) => {
  const module = await original<typeof import("../src/agents/drafts.ts")>();
  const finishedByPage: typeof module.finishedByPage = (...args) => {
    const decide = module.finishedByPage(...args);
    const draftId = args[3];
    if (!decide || !draftId) return decide;
    return async (tx, id) => {
      const finish = await decide(tx, id);
      decision.observed(draftId);
      return finish;
    };
  };
  return { ...module, finishedByPage };
});

// Keep the first writer in its transaction while the other arrives, in either order.
const writing = vi.hoisted(() => ({ hold: null as Promise<void> | null, held: () => {} }));
vi.mock("../src/content/revisions.ts", async (importOriginal) => {
  const module = await importOriginal<typeof import("../src/content/revisions.ts")>();
  return {
    ...module,
    writeDashboardRevision: async (...args: Parameters<typeof module.writeDashboardRevision>) => {
      await module.writeDashboardRevision(...args);
      const hold = writing.hold;
      if (hold) {
        writing.hold = null;
        writing.held();
        await hold;
      }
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

    const headings = new Map<string, string>();

    /** Has `client` draft a new dashboard of one heading; answers the draft's id. */
    async function draftDashboard(client: Client, name: string, collectionId?: string) {
      const drafted = await tool(client, "draft_dashboard", {
        name,
        cards: [{ id: newId(), tabId: null, kind: "heading", text: name, x: 0, y: 0, w: 12, h: 1 }],
        ...(collectionId ? { collectionId } : {}),
      });
      if (!drafted.ok) throw new Error(`draft_dashboard refused: ${JSON.stringify(drafted.value)}`);
      const id = (drafted.value as { draft: { id: string } }).draft.id;
      const opened = await ana.ok(draftRoutes.get, { params: { id } });
      if (opened.kind !== "dashboard" || !opened.cards[0]) throw new Error("Missing heading");
      headings.set(id, opened.cards[0].id);
      return id;
    }

    /** A page that already made a dashboard, saving into it with the draft's card and id. */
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
            {
              id: headings.get(draftId) ?? "",
              tabId: null,
              kind: "heading",
              text: name,
              x: 0,
              y: 0,
              w: 12,
              h: 1,
            },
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

    async function draftOf(item: "question" | "dashboard", name: string) {
      if (item === "dashboard") return draftDashboard(agent, name);
      const drafted = await tool(agent, "draft_question", { name, query: counted() });
      return draftQuestionOutput.parse(drafted.value).draft.id;
    }

    it.each(["question", "dashboard"] as const)(
      "decides the %s draft even when preparation refuses the size of the save",
      async (item) => {
        const name = `Large ${item}`;
        const draftId = await draftOf(item, name);
        const common = { name, draftId, collectionId: personal };
        // Each part fits its field. The size of the whole fails during preparation.
        const send = () =>
          item === "question"
            ? ana.call(questionRoutes.create, {
                body: {
                  ...common,
                  query: counted(),
                  visualization: {
                    type: "auto",
                    settings: { text: "x".repeat(MAX_QUESTION_BYTES) },
                  },
                },
              })
            : ana.call(dashboardRoutes.create, {
                body: {
                  ...common,
                  description: null,
                  parameters: [],
                  tabs: [],
                  cards: Array.from(
                    { length: Math.ceil(MAX_DASHBOARD_BYTES / 20_000) },
                    (_, y) => ({
                      id: newId(),
                      kind: "text" as const,
                      text: "x".repeat(20_000),
                      tabId: null,
                      x: 0,
                      y,
                      w: 6,
                      h: 1,
                    }),
                  ),
                },
              });
        const table = item === "question" ? questions : dashboards;
        const named = () =>
          server.services.db.select({ id: table.id }).from(table).where(eq(table.name, name));
        expect(await send()).toMatchObject({
          status: 400,
          body: { error: { message: expect.stringMatching(/too large to save/) } },
        });
        expect(await named()).toEqual([]);
        await ana.ok(draftRoutes.get, { params: { id: draftId } });
        const result = await tool(agent, "publish_draft", { draftId, change: "New" });
        const { published } = publishDraftOutput.parse(result.value);
        if (!published) throw new Error("The publisher should see what it saved.");
        expect(await send()).toMatchObject({
          status: 409,
          body: {
            error: { details: { draftSaved: true, savedAs: { id: published.id, kind: item } } },
          },
        });
        expect(await named()).toEqual([{ id: published.id }]);
      },
    );

    if (kind === "postgres") {
      it.each(["question", "dashboard"] as const)(
        "decides the draft before the first lock on the %s being edited",
        async (item) => {
          if (!fresh) throw new Error("This test needs two PostgreSQL sessions.");
          const name = `Lock order for a ${item}`;
          const draftId = await draftOf(item, name);
          const made =
            item === "question"
              ? await ana.ok(questionRoutes.create, {
                  body: { name, query: counted(), collectionId: personal },
                })
              : await ana.ok(dashboardRoutes.create, { body: { name, collectionId: personal } });
          const events: string[] = [];
          const session = await testSession(fresh.url);
          try {
            // Hold only this item's row. The saving session must already have decided
            // and locked this draft by the time it tries to lock that row.
            await session.query("begin");
            await session.query(
              item === "question"
                ? "select id from questions where id = $1 for update"
                : "select id from dashboards where id = $1 for update",
              [made.id],
            );
            decision.observed = (id) => {
              if (id === draftId) events.push("draft decided");
            };
            const saving = watch(
              item === "question"
                ? ana.call(questionRoutes.update, {
                    params: { id: made.id },
                    body: { name: "Edited", revision: made.revision, draftId },
                  })
                : savedOnThePage(made, "Edited", draftId),
            );
            try {
              expect(await session.settledOrWaiting(saving.settled, 1)).toBe(false);
              const blocked = await session.query(
                "select pid from pg_stat_activity where datname = current_database() and pg_backend_pid() = any(pg_blocking_pids(pid))",
              );
              expect(blocked).toHaveLength(1);
              events.push("item lock requested");
              expect(events).toEqual(["draft decided", "item lock requested"]);
              expect(
                await session.query("select id from drafts where id = $1 for update skip locked", [
                  draftId,
                ]),
              ).toEqual([]);
            } finally {
              await session.query("rollback");
              await saving.promise;
            }
            expect((await saving.promise).status).toBe(200);
            expect(await finishedAs(draftId)).toBe(made.id);
          } finally {
            decision.observed = () => {};
            await session.end();
          }
        },
      );
    }

    it("opening twice and previewing a new dashboard make nothing, then Save makes one whole first revision", async () => {
      const name = "New from the page";
      const draftId = await draftDashboard(agent, name);
      await ana.ok(draftRoutes.get, { params: { id: draftId } });
      const named = () =>
        server.services.db
          .select({ id: dashboards.id })
          .from(dashboards)
          .where(eq(dashboards.name, name));
      expect(await named()).toEqual([]);
      const query = counted();
      const questionId = newId();
      const tabId = newId();
      const card = {
        id: newId(),
        questionId,
        tabId,
        kind: "question" as const,
        x: 0,
        y: 1,
        w: 12,
        h: 6,
      };
      const body = {
        collectionId: personal,
        name,
        description: null,
        draftId,
        parameters: [],
        tabs: [{ id: tabId, name: "Orders" }],
        cards: [
          {
            id: headings.get(draftId) ?? "",
            tabId,
            kind: "heading" as const,
            text: name,
            x: 0,
            y: 0,
            w: 12,
            h: 1,
          },
          card,
        ],
        questions: [
          {
            id: questionId,
            name: "Orders",
            description: null,
            query,
            visualization: AUTO_VISUALIZATION,
          },
        ],
      };
      const preview = (id: string) =>
        runEvents(ana, runRoutes.newDashboard, {
          params: { id },
          body: {
            cardIds: [card.id],
            draft: { parameters: [], cards: [{ id: card.id, questionId, query, wiring: [] }] },
          },
        });
      expect(await preview(personal)).toContainEqual(
        expect.objectContaining({ type: "result", key: card.id }),
      );
      expect(await preview(newId())).toContainEqual(expect.objectContaining({ type: "error" }));
      expect(await named()).toEqual([]);
      expect(await finishedAs(draftId)).toBeNull();
      const saved = await ana.ok(dashboardRoutes.create, { body });
      expect(saved).toMatchObject({
        revision: 1,
        tabs: body.tabs,
        cards: [{ id: headings.get(draftId) }, { id: card.id }],
        questions: [{ id: questionId, revision: 1 }],
      });
      expect(await finishedAs(draftId)).toBe(saved.id);
      const replay = await ana.call(dashboardRoutes.create, { body });
      expect(replay).toMatchObject({
        status: 409,
        body: {
          error: { details: { draftSaved: true, savedAs: { kind: "dashboard", id: saved.id } } },
        },
      });
      expect(await named()).toEqual([{ id: saved.id }]);
      expect(await stored(saved.id)).toEqual({ revision: 1, cards: 2 });

      // An open draft can still meet an id in use while writing its cards. Roll back the
      // whole first revision and leave that draft open for a corrected save.
      const another = await draftDashboard(agent, name);
      const conflict = await ana.call(dashboardRoutes.create, {
        body: { ...body, draftId: another, questions: [], cards: body.cards.slice(0, 1) },
      });
      expect(conflict).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect(conflict.body).not.toHaveProperty("error.details.draftSaved");
      expect(await named()).toEqual([{ id: saved.id }]);
      expect(await finishedAs(another)).toBeNull();
    });

    it.each(["page", "agent"])(
      "two creates, the page and the %s, leave one dashboard and one heading",
      async (other) => {
        const name = `Only one, ${other}`;
        const draftId = await draftDashboard(agent, name);
        const save = () =>
          ana.call(dashboardRoutes.create, {
            body: {
              collectionId: personal,
              name,
              description: null,
              parameters: [],
              tabs: [],
              draftId,
              cards: [
                {
                  id: headings.get(draftId) ?? "",
                  kind: "heading",
                  text: name,
                  tabId: null,
                  x: 0,
                  y: 0,
                  w: 12,
                  h: 1,
                },
              ],
            },
          });
        const [first, second] = await Promise.all([
          save(),
          other === "page" ? save() : tool(agent, "publish_draft", { draftId, change: "Create" }),
        ]);
        const id = await finishedAs(draftId);
        expect(
          await server.services.db
            .select({ id: dashboards.id })
            .from(dashboards)
            .where(eq(dashboards.name, name)),
        ).toEqual([{ id }]);
        expect(await stored(id ?? "")).toEqual({ revision: 1, cards: 1 });
        const lost = {
          status: 409,
          body: { error: { details: { draftSaved: true, savedAs: { kind: "dashboard", id } } } },
        };
        if ("status" in second) {
          expect([first.status, second.status].sort()).toEqual([200, 409]);
          expect(first.status === 409 ? first : second).toMatchObject(lost);
        } else {
          expect(second).toMatchObject({ ok: true, value: { published: { id } } });
          expect(first).toMatchObject(first.status === 200 ? { body: { id } } : lost);
        }
        expect(await save()).toMatchObject(lost);
      },
    );

    it("agent first: the page's save is refused, saying so and naming what it was saved as, and saves nothing", async () => {
      const draftId = await draftDashboard(agent, "Agent first");
      const name = "Agent first, on the page";
      const made = await ana.ok(dashboardRoutes.create, { body: { name, collectionId: personal } });
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      const agents = (published.value as { published: { id: string } }).published.id;
      const save = () => savedOnThePage(made, name, draftId);
      const page = { id: made.id, saved: await save() };
      expect(await save()).toMatchObject({ status: page.saved.status, body: page.saved.body });
      // Even the revision check in preparation must not hide the winner.
      expect(await savedOnThePage({ ...made, revision: 2 }, name, draftId)).toMatchObject({
        status: page.saved.status,
        body: page.saved.body,
      });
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
      // Lost answer: an identical retry still has the old revision and meets the ordinary conflict.
      const retry = (revision: number) =>
        savedOnThePage({ id: page.id, revision }, "Page first, on the page", draftId);
      const stale = await retry(1);
      expect(stale).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect(stale.body).not.toHaveProperty("error.details.draftSaved");
      expect(await stored(page.id)).toEqual({ revision: 2, cards: 1 });
      // With the new revision the same document is taken as an ordinary save.
      expect((await retry(2)).status).toBe(200);
      expect(await stored(page.id)).toEqual({ revision: 3, cards: 1 });
      expect(await finishedAs(draftId)).toBe(page.id);
    });

    it("a new question's draft: the page's save that comes second makes no question", async () => {
      const drafted = await tool(agent, "draft_question", { name: "Counted", query: counted() });
      const draftId = (drafted.value as { draft: { id: string } }).draft.id;
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      const agents = (published.value as { published: { id: string } }).published.id;
      const page = await ana.call(questionRoutes.create, {
        body: { name: "Counted", collectionId: personal, query: counted(), draftId },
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
        .where(eq(questions.name, "Counted"));
      expect(made).toEqual([{ id: agents }]);
    });

    it("a finished question draft takes precedence over another question's stale revision", async () => {
      const other = await ana.ok(questionRoutes.create, {
        body: { name: "Other", collectionId: personal, query: counted() },
      });
      const drafted = await tool(agent, "draft_question", { name: "Published", query: counted() });
      const draftId = (drafted.value as { draft: { id: string } }).draft.id;
      const published = await tool(agent, "publish_draft", { draftId, change: "New" });
      const savedAs = (published.value as { published: { id: string } }).published.id;
      const save = (id: string, revision: number) =>
        ana.call(questionRoutes.update, {
          params: { id },
          body: { name: "Edited", revision, draftId },
        });
      expect(await save(other.id, other.revision + 1)).toMatchObject({
        status: 409,
        body: {
          error: { details: { draftSaved: true, savedAs: { kind: "question", id: savedAs } } },
        },
      });
      expect((await save(savedAs, 1)).status).toBe(200);
      const stale = await save(savedAs, 1);
      expect(stale.status).toBe(409);
      expect(stale.body).not.toHaveProperty("error.details.draftSaved");
      expect((await save(savedAs, 2)).status).toBe(200);
    });

    it("two pages saving the draft's own heading get one save and one link to it", async () => {
      const draftId = await draftDashboard(agent, "Two pages");
      const [a, b] = await Promise.all([onThePage("First", draftId), onThePage("Second", draftId)]);
      const [winner, loser] = a.saved.status === 200 ? [a, b] : [b, a];
      expect(winner.saved.status).toBe(200);
      expect(loser.saved).toMatchObject({
        status: 409,
        body: {
          error: { details: { draftSaved: true, savedAs: { kind: "dashboard", id: winner.id } } },
        },
      });
      expect(await finishedAs(draftId)).toBe(winner.id);
      expect(await stored(winner.id)).toEqual({ revision: 2, cards: 1 });
      expect(await stored(loser.id)).toEqual({ revision: 1, cards: 0 });
    });

    it.each(["agent", "page"])(
      "%s first, with the other save arriving before commit",
      async (first) => {
        const name = `Held by ${first}`;
        const draftId = await draftDashboard(agent, name);
        const made = await ana.ok(dashboardRoutes.create, {
          body: { name, collectionId: personal },
        });
        const session = fresh && (await testSession(fresh.url));
        let release = () => {};
        writing.hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const held = new Promise<void>((resolve) => {
          writing.held = resolve;
        });
        const publish = () => tool(agent, "publish_draft", { draftId, change: "New" });
        const save = () => savedOnThePage(made, name, draftId);
        const publishing = watch(first === "agent" ? publish() : held.then(publish));
        const saving = watch(first === "page" ? save() : held.then(save));
        try {
          await held;
          // Only PostgreSQL can show a second connection waiting on the draft.
          const second = first === "agent" ? saving : publishing;
          if (session) expect(await session.settledOrWaiting(second.settled, 1)).toBe(false);
        } finally {
          release();
          await session?.end();
        }
        const [page, answer] = await Promise.all([saving.promise, publishing.promise]);
        const id = await finishedAs(draftId);
        expect(answer).toMatchObject({ ok: true, value: { published: { id } } });
        expect(id).toBeTruthy();
        expect(await stored(id ?? "")).toMatchObject({ cards: 1 });
        if (first === "page") {
          expect(page).toMatchObject({ status: 200 });
          expect(id).toBe(made.id);
        } else {
          expect(page).toMatchObject({
            status: 409,
            body: { error: { details: { draftSaved: true, savedAs: { kind: "dashboard", id } } } },
          });
          expect(await stored(made.id)).toEqual({ revision: 1, cards: 0 });
        }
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
