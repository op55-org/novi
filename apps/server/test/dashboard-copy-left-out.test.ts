import {
  attr,
  call,
  col,
  collectionRoutes,
  type Dashboard,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  historyRoutes,
  lit,
  metadataRoutes,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  runRoutes,
  searchRoutes,
} from "@novi/core";
import { and, eq, isNotNull, isNull, notExists } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, dashboardCards, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { runError, runEvents } from "./support/sample-world.ts";
import { changePerson, makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A copy of a dashboard holds what its copier may see. The dashboard is in
 * the Board room, which Readers may see and few others; a copy goes on the
 * Open desk, which Readers may change and everyone may see. A question of
 * the dashboard's own that its copier may not run would be opened there to
 * people who may read its data and could not open the Board room: two people
 * who each lack one half would get the whole.
 */

type Copier = "rita" | "sam" | "una" | "admin";
type Own = "Orders here" | "Pay" | "High pay" | "In SQL";

const EVERY: Own[] = ["High pay", "In SQL", "Orders here", "Pay"];

let world: World;
let desk = "";
let payroll = "";
let original: Dashboard;
/** Who copies. */
let copiers: Record<Copier, TestClient>;
/** May see all of the data, and not the Board room. */
let pat: TestClient;
const ids = new Map<Own, string>();
const tabs = { orders: newId(), pay: newId() };

beforeAll(async () => {
  world = await buildWorld({ rows: true });
  const { admin, server, ids: known } = world;
  const readers = await makeGroup(admin, "Readers");
  const floor = await makeGroup(admin, "Shop floor");
  const regional = await makeGroup(admin, "Regional");
  payroll = await makeGroup(admin, "Payroll");
  const person = (name: string, groupIds: string[]) =>
    server.addUser(admin, { email: `${name}@example.com`, name, groupIds });
  copiers = {
    rita: await person("rita", [readers, floor]),
    sam: await person("sam", [readers, regional]),
    una: await person("una", [readers, floor, payroll]),
    admin,
  };
  pat = await person("pat", [payroll]);
  await changePerson(admin, (await copiers.sam.me()).user.id, { attributes: { region: "EMEA" } });

  await turnOnAgents(admin, { results: "rows" });
  const collection = async (name: string) =>
    (await admin.ok(collectionRoutes.create, { body: { name, parentId: ROOT_COLLECTION_ID } })).id;
  const room = await collection("Board room");
  desk = await collection("Open desk");
  const content = await admin.ok(permissionRoutes.content, {});
  await admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        ...content.grants,
        { groupId: EVERYONE_GROUP_ID, collectionId: room, level: "none" },
        { groupId: readers, collectionId: room, level: "view" },
        { groupId: readers, collectionId: desk, level: "edit" },
      ],
    },
  });
  const data = await admin.ok(permissionRoutes.data, { params: { id: known.source } });
  const on = { datasourceId: known.source, level: "view" } as const;
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: known.source },
    body: {
      revision: data.revision,
      grants: [
        // The shop's tables and not salaries, so no SQL either.
        { ...on, groupId: floor, scope: { kind: "source" } },
        { ...on, groupId: floor, scope: { kind: "schema", schema: "hr" }, level: "none" },
        // Orders alone, and of those their region's.
        {
          ...on,
          groupId: regional,
          scope: { kind: "table", tableId: known.orders },
          rowPolicy: call("=", [col("region"), attr("region")]),
        },
        { ...on, groupId: payroll, scope: { kind: "source" } },
      ],
    },
  });

  const box = { x: 12, w: 6, h: 4 };
  const made = await admin.ok(dashboardRoutes.create, {
    body: {
      name: "Board pack",
      description: null,
      collectionId: room,
      parameters: [
        { id: "region", name: "Region", slug: "region", type: "text" },
        { id: "amount", name: "Amount", slug: "amount", type: "number" },
      ],
      tabs: [
        { id: tabs.orders, name: "Orders" },
        { id: tabs.pay, name: "People" },
      ],
      cards: [
        { ...box, id: newId(), tabId: tabs.pay, y: 0, kind: "text", text: "Read with care." },
        // Of a question in a collection: the same one on every copy, whoever makes it.
        {
          ...box,
          id: newId(),
          tabId: tabs.pay,
          y: 4,
          kind: "question",
          questionId: known.salariesQuestion,
        },
      ],
    },
  });
  const add = async (name: Own, query: Query, parameterId?: string, column = "region") => {
    const { id, dashboard } = await addOwnedQuestion(admin, made.id, {
      name,
      query,
      ...(parameterId === undefined
        ? {}
        : {
            wiring: [
              { parameterId, target: { type: "column" as const, stage: 0, column: col(column) } },
            ],
          }),
    });
    ids.set(name, id);
    original = dashboard;
    return id;
  };
  await add("Orders here", world.orders(), "region");
  const pay = await add("Pay", world.table("salaries"), "amount", "amount");
  await add("High pay", {
    ...world.table("salaries"),
    source: { type: "question", questionId: pay },
    stages: [{ filters: [call(">", [col("amount"), lit(60_000)])] }],
  });
  await add("In SQL", world.native("select count(*) as n from public.orders"));
});
afterAll(() => world?.server.stop());

const copyBy = (who: Copier, seen: Dashboard = original) =>
  copiers[who].ok(dashboardRoutes.copy, {
    params: { id: seen.id },
    body: { revision: seen.revision, name: `By ${who}`, collectionId: desk },
  });

const opens = async (client: TestClient, id: string) =>
  (await client.call(questionRoutes.get, { params: { id } })).status;

/** The questions a dashboard has of its own, as they are stored, by name. */
const stored = (dashboardId: string) =>
  world.server.services.db
    .select()
    .from(questions)
    .where(eq(questions.dashboardId, dashboardId))
    .orderBy(questions.name);

describe("a copy holds what its copier may see", () => {
  const table: { who: Copier; lacks: string; copied: Own[] }[] = [
    { who: "rita", lacks: "salaries, so the whole source", copied: ["Orders here"] },
    { who: "sam", lacks: "all but their region's orders", copied: ["Orders here"] },
    { who: "una", lacks: "nothing", copied: EVERY },
    { who: "admin", lacks: "nothing", copied: EVERY },
  ];
  it.each(table)("copied by $who, who lacks $lacks", async ({ who, copied }) => {
    const { admin, server } = world;
    const seen = await copiers[who].ok(dashboardRoutes.get, { params: { id: original.id } });
    const { dashboard: copy, leftOut } = await copyBy(who, seen);
    const rows = await stored(copy.id);
    expect(rows.map((row) => row.name)).toEqual(copied);
    expect(leftOut).toBe(EVERY.length - copied.length);

    // The page could say so before: it was told which cards are of the dashboard's own.
    const told = seen.cards.filter(
      (card) =>
        card.kind === "question" && !card.question.available && card.question.ownedByDashboard,
    );
    expect(told).toHaveLength(leftOut);

    // Nothing stands where a card was left out; what holds nothing of the data is all there.
    const whole = await admin.ok(dashboardRoutes.get, { params: { id: copy.id } });
    const shows = (card: Dashboard["cards"][number]) =>
      card.kind !== "question"
        ? card.kind
        : card.question.available
          ? card.question.name
          : "unavailable";
    expect(whole.cards.map(shows).sort()).toEqual([...copied, "Salaries", "text"].sort());
    expect(whole.tabs.map((tab) => tab.name)).toEqual(["Orders", "People"]);
    expect(whole.parameters).toEqual(original.parameters);
    const wires = whole.cards.flatMap((card) => (card.kind === "question" ? card.wiring : []));
    expect(wires.map((wire) => wire.parameterId).sort()).toEqual(
      copied.includes("Pay") ? ["amount", "region"] : ["region"],
    );
    // One built on another reads the copy of it, never a question of the dashboard copied.
    const own = new Set(rows.map((row) => row.id));
    for (const row of rows) for (const id of row.builtOn ?? []) expect(own.has(id)).toBe(true);

    // Someone who may see the data and not the Board room gets what the copier could show them.
    for (const name of EVERY) expect(await opens(pat, ids.get(name) ?? ""), name).toBe(404);
    for (const row of rows) expect(await opens(pat, row.id), row.name).toBe(200);
    const theirs = await pat.ok(dashboardRoutes.get, { params: { id: copy.id } });
    expect(theirs.questions.map((question) => question.name).sort()).toEqual(copied);

    // The record says how many were left out, and names none.
    const [event] = await server.services.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityId, copy.id), eq(auditEvents.action, "dashboard.create")));
    expect(event?.details).toMatchObject({ copyOf: original.id, leftOut });
    expect((event?.details as { questions: string[] }).questions.sort()).toEqual([...own].sort());
    const record = JSON.stringify(event);
    for (const name of EVERY.filter((each) => !copied.includes(each))) {
      expect(record).not.toContain(name);
      expect(record).not.toContain(ids.get(name));
    }
  });

  it("shows each person their own rows, whatever policy its copier is under", async () => {
    const { admin } = world;
    const { dashboard: copy } = await copyBy("sam");
    const [question] = await stored(copy.id);
    const rowsOf = async (client: TestClient) => {
      const events = await runEvents(client, runRoutes.question, {
        params: { id: question?.id ?? "" },
        body: {},
      });
      const result = events.find((event) => event.type === "result");
      return result?.type === "result" ? result.result.data.length : events;
    };
    expect(await rowsOf(copiers.sam)).toBe(2);
    expect(await rowsOf(pat)).toBe(4);
    expect(await rowsOf(admin)).toBe(4);
  });

  it("tells its copier nothing of what was left out but how many", async () => {
    const { ids: known } = world;
    const rita = copiers.rita;
    const { dashboard: copy } = await copyBy("rita");
    // Its own history starts without them, and no list has a question of theirs they may not see.
    const board = { kind: "dashboard" as const, id: copy.id };
    const token = await makeToken(rita, ["data:read"]);
    const agent = await connect(world.server, token.secret);
    const told = async (name: string, args: Record<string, unknown>) => {
      const answer = await agent.callTool({ name, arguments: args });
      expect(answer.isError, name).toBeFalsy();
      return structured(answer);
    };
    const answers = [
      copy,
      await told("find_content", { words: "pay" }),
      await told("find_content", { limit: 25 }),
      await told("read_dashboard", { dashboardId: copy.id }),
      await told("read_history", board),
      await told("read_version", { ...board, revision: 1 }),
      await rita.ok(historyRoutes.list, { params: board, query: {} }),
      await rita.ok(historyRoutes.get, { params: { ...board, version: 1 } }),
      await rita.ok(collectionRoutes.items, { params: { id: desk }, query: { limit: 100 } }),
      await rita.ok(searchRoutes.search, { query: { q: "pay" } }),
      await rita.ok(searchRoutes.recents, {}),
      await rita.ok(metadataRoutes.questions, { params: { id: known.source }, query: {} }),
    ];
    for (const answer of answers) {
      expect(JSON.stringify(answer)).not.toMatch(/High pay|"Pay"|In SQL|"salaries"|60000/);
    }
    await agent.close();
    const cards = await world.server.services.db
      .select({ questionId: dashboardCards.questionId })
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, copy.id));
    const first = new Set(ids.values());
    expect(cards.filter((card) => first.has(card.questionId ?? ""))).toEqual([]);
  });

  it("leaves out one on a data source its copier may not use, and makes them its maker nowhere", async () => {
    const { admin, server } = world;
    const vault = await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Vault",
        engine: "fake",
        settings: { host: "vault", database: "vault", password: "right" },
        access: "none",
      },
    });
    await server.services.jobs.runDue();
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Safe", collectionId: original.collectionId },
    });
    const { dashboard } = await addOwnedQuestion(admin, made.id, {
      name: "In the vault",
      query: { ...world.native("select 1 as n"), datasourceId: vault.id },
    });
    const { dashboard: copy, leftOut } = await copyBy("rita", dashboard);
    expect({ leftOut, cards: copy.cards }).toEqual({ leftOut: 1, cards: [] });
    const rita = (await copiers.rita.me()).user.id;
    const theirs = await server.services.db
      .select({ name: questions.name })
      .from(questions)
      .where(eq(questions.createdBy, rita));
    expect([...new Set(theirs.map((row) => row.name))]).toEqual(["Orders here"]);
  });

  it("misses no question of the dashboard: one that no card shows is in the trash", async () => {
    const { admin, server } = world;
    const db = server.services.db;
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Pay, narrowed", collectionId: original.collectionId },
    });
    const base = await addOwnedQuestion(admin, made.id, {
      name: "Every salary",
      query: world.table("salaries"),
    });
    const { id: built, dashboard } = await addOwnedQuestion(admin, made.id, {
      name: "The high ones",
      query: {
        ...world.table("salaries"),
        source: { type: "question", questionId: base.id },
        stages: [{ filters: [call(">", [col("amount"), lit(60_000)])] }],
      },
    });
    const document = documentOf(dashboard);
    const cards = document.cards.filter((card) => card.id !== base.cardId);

    // Kept with no card to show it, it is refused; taken off with its card, it goes to the trash.
    const refused = await admin.fails(
      dashboardRoutes.save,
      { params: { id: made.id }, body: { ...document, cards } },
      "invalid-request",
    );
    expect(refused.message).toBe(
      "The question “Every salary” belongs to the dashboard but no card shows it.",
    );
    const saved = await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...document,
        cards,
        questions: document.questions?.filter((question) => question.id !== base.id),
      },
    });
    const [trashed] = await db.select().from(questions).where(eq(questions.id, base.id));
    expect(trashed?.archivedAt).toBeInstanceOf(Date);

    // What was built on it runs on neither dashboard, and says why to who may see it.
    const { dashboard: copy, leftOut } = await copyBy("una", saved);
    expect(leftOut).toBe(0);
    const [copied, ...others] = await stored(copy.id);
    expect({ name: copied?.name, others }).toEqual({ name: "The high ones", others: [] });
    for (const id of [built, copied?.id ?? ""]) {
      const why = await runError(copiers.una, runRoutes.question, { params: { id }, body: {} });
      expect(why).toMatchObject({
        code: "conflict",
        message: "This question reads “Every salary”, which is in the trash.",
      });
    }
    // Someone who may see the data and not the Board room is no nearer to it by the copy.
    expect(await opens(pat, built)).toBe(404);
    expect(await opens(pat, copied?.id ?? "")).toBe(403);

    // So of every dashboard here, saved or copied, each question it has is on one of its cards.
    const uncarded = await db
      .select({ name: questions.name })
      .from(questions)
      .where(
        and(
          isNotNull(questions.dashboardId),
          isNull(questions.archivedAt),
          notExists(
            db
              .select({ id: dashboardCards.id })
              .from(dashboardCards)
              .where(
                and(
                  eq(dashboardCards.questionId, questions.id),
                  eq(dashboardCards.dashboardId, questions.dashboardId),
                ),
              ),
          ),
        ),
      );
    expect(uncarded).toEqual([]);
  });

  it("decides by what they may see when it is made, not when they read the page", async () => {
    const { admin, ids: known } = world;
    const una = await copiers.una.ok(dashboardRoutes.get, { params: { id: original.id } });
    expect(una.questions).toHaveLength(EVERY.length);
    const data = await admin.ok(permissionRoutes.data, { params: { id: known.source } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: known.source },
      body: {
        revision: data.revision,
        grants: data.grants.filter((grant) => grant.groupId !== payroll),
      },
    });
    const { dashboard: copy, leftOut } = await copyBy("una", una);
    expect(leftOut).toBe(3);
    expect((await stored(copy.id)).map((row) => row.name)).toEqual(["Orders here"]);
  });
});
