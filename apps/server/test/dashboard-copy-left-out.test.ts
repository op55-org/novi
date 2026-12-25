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
  type StructuredQuery,
  searchRoutes,
} from "@novi/core";
import { requiredMetadata } from "@novi/query";
import { and, eq, isNotNull, isNull, notExists } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, dashboardCards, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { runError, runEvents, runResult } from "./support/sample-world.ts";
import { changePerson, makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A copy of a dashboard holds what its copier may see, and names nothing of
 * another dashboard. The dashboard is in
 * the Board room, which Readers may see and few others; a copy goes on the
 * Open desk, which Readers may change and everyone may see. A question of
 * the dashboard's own that its copier may not run would be opened there to
 * people who may read its data and could not open the Board room: two people
 * who each lack one half would get the whole. One built on a question that
 * is not in the copy, the first dashboard's in the trash among them, would
 * tie the copy to a dashboard its readers may not know of, and keep that
 * question from being deleted.
 */

type Copier = "rita" | "sam" | "una" | "admin";
type Own = "Orders here" | "Orders, narrowed" | "Pay" | "High pay" | "Top pay" | "In SQL";
/** A dashboard of its own questions: as made, or with the card of "Pay" taken off it since. */
type State = "as made" | "without Pay";

const EVERY: Own[] = ["High pay", "In SQL", "Orders here", "Orders, narrowed", "Pay", "Top pay"];

let world: World;
let desk = "";
let payroll = "";
/** The dashboard copied, in each state, and the ids of the questions it was made with. */
let boards: Record<State, { dashboard: Dashboard; ids: Map<Own, string> }>;
/** It as made. */
let original: Dashboard;
/** Who copies. */
let copiers: Record<Copier, TestClient>;
/** May see all of the data, and not the Board room. */
let pat: TestClient;
let ids: Map<Own, string>;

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

  boards = { "as made": await boardPack(room), "without Pay": await boardPack(room) };
  ({ dashboard: original, ids } = boards["as made"]);
  const narrowed = boards["without Pay"];
  const pay = narrowed.ids.get("Pay");
  const document = documentOf(narrowed.dashboard);
  narrowed.dashboard = await admin.ok(dashboardRoutes.save, {
    params: { id: narrowed.dashboard.id },
    body: {
      ...document,
      cards: document.cards.filter((card) => card.kind !== "question" || card.questionId !== pay),
      questions: document.questions?.filter((question) => question.id !== pay),
    },
  });
});
afterAll(() => world?.server.stop());

/** What the dashboard says of the saved question on salaries, on the card that shows it. */
const SAID = "What the board is paid";

/** Makes the dashboard to copy: a text, a question in a collection, and questions of its own. */
async function boardPack(collectionId: string) {
  const { admin, ids: known } = world;
  const box = { x: 12, w: 6, h: 4 };
  const tabs = { orders: newId(), pay: newId() };
  const made = await admin.ok(dashboardRoutes.create, {
    body: {
      name: "Board pack",
      description: null,
      collectionId,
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
        // Of a question in a collection, with a title and a wire that are the dashboard's alone.
        {
          ...box,
          id: newId(),
          tabId: tabs.pay,
          y: 4,
          kind: "question",
          questionId: known.salariesQuestion,
          overrides: { title: SAID },
          wiring: [
            {
              parameterId: "amount",
              target: { type: "column", stage: 0, column: col("amount") },
            },
          ],
        },
      ],
    },
  });
  const board = { dashboard: made, ids: new Map<Own, string>() };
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
    board.ids.set(name, id);
    board.dashboard = dashboard;
    return id;
  };
  await add("Orders here", world.orders(), "region");
  await add("Orders, narrowed", builtOn(known.ordersQuestion, { fields: [col("region")] }));
  const pay = await add("Pay", world.table("salaries"), "amount", "amount");
  const over = (least: number) => ({ filters: [call(">", [col("amount"), lit(least)])] });
  const high = await add("High pay", builtOn(pay, over(60_000)));
  await add("Top pay", builtOn(high, over(70_000)));
  await add("In SQL", world.native("select count(*) as n from public.orders"));
  return board;
}

/** A query built on a question. */
const builtOn = (questionId: string, stage: StructuredQuery["stages"][number]): Query => ({
  ...world.table("orders"),
  source: { type: "question", questionId },
  stages: [stage],
});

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

/**
 * What a dashboard's own questions name that belongs to another dashboard:
 * in the query, in the questions its row says it is built on (which keep one
 * from being deleted), and in those its tables were worked out from.
 */
async function namedElsewhere(dashboardId: string): Promise<string[]> {
  const every = await world.server.services.db
    .select({ id: questions.id, dashboardId: questions.dashboardId })
    .from(questions);
  const elsewhere = new Set(
    every.flatMap((row) =>
      row.dashboardId !== null && row.dashboardId !== dashboardId ? [row.id] : [],
    ),
  );
  return (await stored(dashboardId))
    .flatMap((row) => [
      ...requiredMetadata(row.query).questions,
      ...(row.builtOn ?? []),
      ...(row.readsBasis?.questions.map((read) => read.id) ?? []),
    ])
    .filter((id) => elsewhere.has(id));
}

describe("a copy holds what its copier may see", () => {
  const orders: Own[] = ["Orders here", "Orders, narrowed"];
  const table: { state: State; who: Copier; lacks: string; copied: Own[] }[] = [
    { state: "as made", who: "rita", lacks: "salaries, so the whole source", copied: orders },
    { state: "as made", who: "sam", lacks: "all but their region's orders", copied: orders },
    { state: "as made", who: "una", lacks: "nothing", copied: EVERY },
    { state: "as made", who: "admin", lacks: "nothing", copied: EVERY },
    // "High pay" is built on one in the trash now, and "Top pay" on "High pay".
    { state: "without Pay", who: "rita", lacks: "salaries", copied: orders },
    { state: "without Pay", who: "sam", lacks: "all but orders", copied: orders },
    { state: "without Pay", who: "una", lacks: "nothing", copied: ["In SQL", ...orders] },
    { state: "without Pay", who: "admin", lacks: "nothing", copied: ["In SQL", ...orders] },
  ];
  it.each(table)("$state, copied by $who, who lacks $lacks", async ({ state, who, copied }) => {
    const { admin, server } = world;
    const first = boards[state];
    const seen = await copiers[who].ok(dashboardRoutes.get, {
      params: { id: first.dashboard.id },
    });
    const { dashboard: copy, leftOut } = await copyBy(who, seen);
    const rows = await stored(copy.id);
    expect(rows.map((row) => row.name).sort()).toEqual(copied);
    // Whoever may not see salaries may not see the saved question on them either.
    const saved = who === "una" || who === "admin" ? ["Salaries"] : [];
    const carded = (state === "as made" ? EVERY.length : EVERY.length - 1) + 1;
    expect(leftOut).toBe(carded - copied.length - saved.length);
    // The page could say so before, and a copy of the copy leaves out nothing.
    expect([seen.copyLeavesOut, copy.copyLeavesOut]).toEqual([leftOut, 0]);

    // Nothing stands where a card was left out; what holds nothing of the data is all there.
    const whole = await admin.ok(dashboardRoutes.get, { params: { id: copy.id } });
    const shows = (card: Dashboard["cards"][number]) =>
      card.kind !== "question"
        ? card.kind
        : card.question.available
          ? card.question.name
          : "unavailable";
    expect(whole.cards.map(shows).sort()).toEqual([...copied, ...saved, "text"].sort());
    expect(whole.tabs.map((tab) => tab.name)).toEqual(["Orders", "People"]);
    expect(whole.parameters).toEqual(first.dashboard.parameters);
    const wires = whole.cards.flatMap((card) => (card.kind === "question" ? card.wiring : []));
    expect(wires.map((wire) => wire.parameterId).sort()).toEqual([
      ...(copied.includes("Pay") ? ["amount"] : []),
      ...saved.map(() => "amount"),
      "region",
    ]);
    // Nor is what the dashboard says of one they may not see, for a reader of the copy who may.
    const cards = await server.services.db
      .select()
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, copy.id));
    expect(JSON.stringify(cards).includes(SAID)).toBe(saved.length > 0);
    expect(JSON.stringify(seen).includes(SAID)).toBe(saved.length > 0);

    // Someone who may see the data and not the Board room gets what the copier could show them.
    for (const [name, id] of first.ids) expect(await opens(pat, id), name).toBe(404);
    for (const row of rows) expect(await opens(pat, row.id), row.name).toBe(200);
    const theirs = await pat.ok(dashboardRoutes.get, { params: { id: copy.id } });
    expect(theirs.questions.map((question) => question.name).sort()).toEqual(copied);

    // The record says how many were left out, and names none.
    const [event] = await server.services.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityId, copy.id), eq(auditEvents.action, "dashboard.create")));
    const details = event?.details as { questions: string[] } | undefined;
    expect(details).toMatchObject({ copyOf: first.dashboard.id, leftOut });
    expect(details?.questions.sort()).toEqual(rows.map((row) => row.id).sort());
    const record = JSON.stringify(event);
    for (const name of EVERY.filter((each) => !copied.includes(each))) {
      expect(record).not.toContain(name);
      expect(record).not.toContain(first.ids.get(name));
    }

    // The rule: no question in a copy names a question of another dashboard.
    expect(await namedElsewhere(copy.id)).toEqual([]);
  });

  it("shows each person their own rows, whatever policy its copier is under", async () => {
    const { admin } = world;
    const { dashboard: copy } = await copyBy("sam");
    const question = (await stored(copy.id)).find((row) => row.name === "Orders here");
    /** The ids of the orders the copy's question answers them. */
    const orders = async (client: TestClient) => {
      const params = { id: question?.id ?? "" };
      const { columns, data } = await runResult(client, runRoutes.question, { params, body: {} });
      const ids = data[columns.findIndex((column) => column.name === "id")];
      return Array.isArray(ids) ? [...ids].sort() : ids;
    };
    // Two of the four are of the copier's region.
    expect(await orders(copiers.sam)).toEqual([1, 3]);
    expect(await orders(pat)).toEqual([1, 2, 3, 4]);
    expect(await orders(admin)).toEqual([1, 2, 3, 4]);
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
      expect(JSON.stringify(answer)).not.toMatch(
        /High pay|Top pay|"Pay"|In SQL|"salaries"|60000|70000/,
      );
    }
    await agent.close();
    const cards = await world.server.services.db
      .select({ questionId: dashboardCards.questionId })
      .from(dashboardCards)
      .where(eq(dashboardCards.dashboardId, copy.id));
    const first = new Set(ids.values());
    expect(cards.filter((card) => first.has(card.questionId ?? ""))).toEqual([]);
  });

  it("holds one of a question in a collection in the trash, which its copier may still see", async () => {
    const { admin, ids: known } = world;
    const { id } = await admin.ok(questionRoutes.create, {
      body: { name: "Orders, once", collectionId: known.shared, query: world.orders() },
    });
    const card = { id: newId(), tabId: null, x: 0, y: 0, w: 6, h: 4 };
    const made = await admin.ok(dashboardRoutes.create, {
      body: {
        name: "Orders of old",
        description: null,
        collectionId: original.collectionId,
        parameters: [],
        tabs: [],
        cards: [{ ...card, kind: "question", questionId: id }],
      },
    });
    await admin.ok(questionRoutes.trash, { params: { id }, body: { revision: 1 } });
    const { dashboard: copy, leftOut } = await copyBy("rita", made);
    expect(leftOut).toBe(0);
    expect(copy.cards).toMatchObject([{ questionId: id, question: { available: false } }]);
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
    expect([...new Set(theirs.map((row) => row.name))].sort()).toEqual(orders);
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

    // What is built on it runs for nobody, and says why to who may see it: a copy has neither.
    const run = () =>
      runEvents(copiers.una, runRoutes.question, { params: { id: built }, body: {} });
    const why = await runError(copiers.una, runRoutes.question, {
      params: { id: built },
      body: {},
    });
    expect(why).toMatchObject({
      code: "conflict",
      message: "This question reads “Every salary”, which is in the trash.",
    });
    expect(saved.copyLeavesOut).toBe(1);
    const { dashboard: copy, leftOut } = await copyBy("una", saved);
    expect({ leftOut, cards: copy.cards }).toEqual({ leftOut: 1, cards: [] });
    expect(await stored(copy.id)).toEqual([]);

    // The first one is its editors' to change as before, and its question comes back to it alone.
    const back = await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        ...document,
        revision: saved.revision,
        questions: document.questions?.map((question) =>
          question.id === base.id && trashed
            ? { ...question, revision: trashed.revision }
            : question,
        ),
      },
    });
    expect(back.copyLeavesOut).toBe(0);
    expect((await run()).some((event) => event.type === "result")).toBe(true);
    expect(await stored(copy.id)).toEqual([]);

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

  it("leaves out one built on a question of another dashboard, which its copy would name", async () => {
    const { admin } = world;
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Beside it", collectionId: original.collectionId },
    });
    const { id } = await addOwnedQuestion(admin, made.id, {
      name: "Theirs, narrowed",
      query: builtOn(world.ids.ordersQuestion, { fields: [col("region")] }),
    });
    // As a stored one may be, which no save writes.
    const theirs = ids.get("Orders here") ?? "";
    const query = builtOn(theirs, { fields: [col("region")] });
    await world.server.services.db
      .update(questions)
      .set({ query, builtOn: [theirs] })
      .where(eq(questions.id, id));
    expect(await namedElsewhere(made.id)).not.toEqual([]);
    const dashboard = await admin.ok(dashboardRoutes.get, { params: { id: made.id } });
    expect(dashboard.copyLeavesOut).toBe(1);
    const { dashboard: copy, leftOut } = await copyBy("una", dashboard);
    expect({ leftOut, cards: copy.cards }).toEqual({ leftOut: 1, cards: [] });
  });

  it("names none in what a question's tables were worked out from, even out of date", async () => {
    const { db } = world.server.services;
    const pay = ids.get("Pay") ?? "";
    const high = eq(questions.id, ids.get("High pay") ?? "");
    // As it is kept when the question under it has changed since.
    const readsBasis = { generation: 1, questions: [{ id: pay, revision: 99 }], resolved: true };
    await db.update(questions).set({ readsBasis }).where(high);
    const { dashboard: copy } = await copyBy("admin");
    await db.update(questions).set({ readsBasis: null }).where(high);
    expect(await namedElsewhere(copy.id)).toEqual([]);
    // It is still due to be worked out again: no question is at the revision it names.
    const rows = await stored(copy.id);
    const read = rows.find((row) => row.name === "High pay")?.readsBasis?.questions;
    expect(read).toEqual([{ id: rows.find((row) => row.name === "Pay")?.id, revision: 0 }]);
  });

  it("names none its chain no longer goes through, and is worked out for the copy", async () => {
    const { admin, server, ids: known } = world;
    const board = await admin.ok(dashboardRoutes.create, {
      body: { name: "Orders with names", collectionId: original.collectionId },
    });
    // "End" reads a customer's name through a key it finds in "Middle", built on "First".
    const first = await addOwnedQuestion(admin, board.id, {
      name: "First",
      query: world.table("orders"),
    });
    const middle = await addOwnedQuestion(admin, board.id, {
      name: "Middle",
      query: builtOn(first.id, {}),
    });
    const named = { fields: [col("name", { via: ["customer_id"] })] };
    await addOwnedQuestion(admin, board.id, {
      name: "End",
      query: builtOn(middle.id, named),
    });
    const saved = await addOwnedQuestion(admin, board.id, {
      name: "On a saved one",
      query: builtOn(known.ordersQuestion, named),
    });
    const basis = async (id: string, name: string) =>
      (await stored(id)).find((row) => row.name === name)?.readsBasis;
    const readBy = async (id: string, name: string) =>
      (await basis(id, name))?.questions.map((read) => read.id);
    expect(await readBy(board.id, "End")).toContain(first.id);

    // "Middle" is on the table itself now, and "First" is off the dashboard, in one save.
    const document = documentOf(saved.dashboard);
    const changed = await admin.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        ...document,
        cards: document.cards.filter((card) => card.id !== first.cardId),
        questions: document.questions
          ?.filter((question) => question.id !== first.id)
          .map((question) =>
            question.id === middle.id ? { ...question, query: world.table("orders") } : question,
          ),
      },
    });
    // Copied before the job has worked "End" out again: it still says "First".
    expect(await readBy(board.id, "End")).toContain(first.id);
    const { dashboard: copy, leftOut } = await copyBy("admin", changed);
    expect(leftOut).toBe(0);
    expect(await namedElsewhere(copy.id)).toEqual([]);
    expect(await basis(copy.id, "End")).toMatchObject({ questions: [], resolved: false });
    // One in a collection is the copy's as it is the first one's.
    expect(await basis(copy.id, "On a saved one")).toEqual(await basis(board.id, "On a saved one"));
    expect(await readBy(copy.id, "On a saved one")).toEqual([known.ordersQuestion]);

    await server.services.jobs.runDue();
    const middleCopy = copy.questions.find((question) => question.name === "Middle")?.id;
    expect(await basis(copy.id, "End")).toMatchObject({
      questions: [{ id: middleCopy, revision: 1 }],
      resolved: true,
    });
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
    expect(leftOut).toBe(5);
    expect((await stored(copy.id)).map((row) => row.name).sort()).toEqual(orders);
  });
});
