import {
  type Card,
  call,
  col,
  collectionRoutes,
  type Dashboard,
  dashboardRoutes,
  documentBytes,
  historyRoutes,
  MAX_DASHBOARD_BYTES,
  newId,
  publicLinkRoutes,
  runRoutes,
} from "@novi/core";
import { asc, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import {
  auditEvents,
  dashboardCards,
  dashboards,
  dashboardTabs,
  questions,
  revisions,
  subscriptions,
} from "../src/db/schema.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { makeLink, sharing } from "./support/public-links.ts";
import { runEvents } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Copying a dashboard: the server makes the copy in one step, of the
 * dashboard as saved, with those of its own questions that the person may
 * see (`dashboard-copy-left-out.test.ts`), and each of its cards is decided
 * when it runs.
 */

let world: World;
/**
 * In Shared: two tabs, two filters, cards of a saved question on orders and
 * of one on salaries, which the viewer may not read, one of each other kind,
 * and three questions of its own: on orders, built on that one, and on
 * salaries.
 */
let original: Dashboard;

const read = (client: TestClient, id: string) => client.ok(dashboardRoutes.get, { params: { id } });
const copyOf = async (
  client: TestClient,
  dashboard: Pick<Dashboard, "id" | "revision">,
  body: { name: string; collectionId: string; description?: string | null },
) =>
  (
    await client.ok(dashboardRoutes.copy, {
      params: { id: dashboard.id },
      body: { revision: dashboard.revision, ...body },
    })
  ).dashboard;

beforeAll(async () => {
  world = await buildWorld({ rows: true });
  const { admin, ids } = world;
  const sales = newId();
  const people = newId();
  const box = { tabId: sales, x: 0, w: 6, h: 4 };
  const wiring = [
    {
      parameterId: "region",
      target: { type: "column" as const, stage: 0, column: col("region") },
    },
  ];
  const made = await admin.ok(dashboardRoutes.create, {
    body: {
      name: "Weekly sales",
      description: "What the *team* reads on Mondays.",
      collectionId: ids.shared,
      parameters: [
        {
          id: "region",
          name: "Region",
          slug: "region",
          type: "text",
          default: "EMEA",
          values: { source: "targets" },
        },
        { id: "amount", name: "Amount", slug: "amount", type: "number" },
      ],
      tabs: [
        { id: sales, name: "Sales" },
        { id: people, name: "People" },
      ],
      cards: [
        {
          ...box,
          id: newId(),
          y: 0,
          kind: "question",
          questionId: ids.ordersQuestion,
          overrides: { title: "Every order" },
          wiring,
        },
        { ...box, id: newId(), y: 4, kind: "heading", text: "By region" },
        { ...box, id: newId(), y: 8, kind: "text", text: "# Notes\n\nRead with care." },
        {
          ...box,
          id: newId(),
          tabId: people,
          y: 12,
          kind: "link",
          url: "https://example.org/pay",
          title: "Bands",
        },
        {
          ...box,
          id: newId(),
          tabId: people,
          y: 16,
          kind: "question",
          questionId: ids.salariesQuestion,
          overrides: { title: "Every salary" },
        },
      ],
    },
  });
  const orders = await addOwnedQuestion(admin, made.id, {
    name: "Orders here",
    query: world.orders(),
    wiring,
  });
  await addOwnedQuestion(admin, made.id, {
    name: "Orders by region",
    query: {
      ...world.orders(),
      source: { type: "question", questionId: orders.id },
      stages: [
        {
          breakouts: [{ name: "region", expr: col("region") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    },
  });
  const pay = await addOwnedQuestion(admin, made.id, {
    name: "Pay",
    query: world.table("salaries"),
  });
  original = pay.dashboard;
});
afterAll(() => world?.server.stop());

/** A card without its ids and without what is said of its question. */
const shape = (card: Card) => {
  const { id: _id, tabId: _tabId, ...rest } = card;
  if (rest.kind !== "question") return rest;
  const { questionId: _questionId, question, ...kept } = rest;
  return { ...kept, name: question.available ? question.name : null };
};

/** What each card answers when a person runs it: its rows, or why it is refused. */
async function answers(client: TestClient, dashboard: Dashboard) {
  const cards = dashboard.cards.filter((card) => card.kind === "question");
  const events = await runEvents(client, runRoutes.dashboard, {
    params: { id: dashboard.id },
    body: { cardIds: cards.map((card) => card.id), parameters: { region: "EMEA" } },
  });
  return cards.map((card) => {
    const event = events.find(
      (each) =>
        (each.type === "result" || each.type === "error") && "key" in each && each.key === card.id,
    );
    if (event?.type === "result") return event.result.data;
    if (event?.type === "error") return event.error;
    return "no answer";
  });
}

describe("a copy of a dashboard", () => {
  it("holds its layout, tabs, filters, wiring and own questions, and is another dashboard", async () => {
    const { analyst, admin, ids } = world;
    const copy = await copyOf(admin, original, {
      name: "Weekly sales (copy)",
      collectionId: ids.salesTeam,
    });
    expect(copy).toMatchObject({
      name: "Weekly sales (copy)",
      description: original.description,
      collectionId: ids.salesTeam,
      revision: 1,
      archived: false,
      parameters: original.parameters,
      createdBy: { name: (await admin.me()).user.name },
    });
    expect(copy.tabs.map((tab) => tab.name)).toEqual(["Sales", "People"]);
    expect(copy.cards.map(shape)).toEqual(original.cards.map(shape));
    // Each card is on the copy's tab of the same place.
    const place = (dashboard: Dashboard) =>
      dashboard.cards.map((card) => dashboard.tabs.findIndex((tab) => tab.id === card.tabId));
    expect(place(copy)).toEqual(place(original));

    // Nothing but a saved question is shared between the two.
    const idsOf = (dashboard: Dashboard) => [
      dashboard.id,
      ...dashboard.tabs.map((tab) => tab.id),
      ...dashboard.cards.map((card) => card.id),
      ...dashboard.questions.map((question) => question.id),
    ];
    expect(idsOf(copy).filter((id) => idsOf(original).includes(id))).toEqual([]);
    const saved = copy.cards.find((card) => card.y === 0);
    expect(saved).toMatchObject({
      questionId: ids.ordersQuestion,
      question: { ownedByDashboard: false },
    });

    // Its own questions are its own, and one built on another is built on the copy of it.
    const named = (name: string) => copy.questions.find((question) => question.name === name);
    expect(copy.questions).toHaveLength(3);
    const [ordersCopy, regionsCopy] = [named("Orders here"), named("Orders by region")];
    expect(ordersCopy).toMatchObject({ query: world.orders(), revision: 1 });
    expect(regionsCopy?.query).toMatchObject({
      source: { type: "question", questionId: ordersCopy?.id },
    });
    const rows = await world.server.services.db
      .select()
      .from(questions)
      .where(eq(questions.dashboardId, copy.id));
    const stored = (id: string | undefined) => rows.find((row) => row.id === id);
    expect(stored(regionsCopy?.id)).toMatchObject({ builtOn: [ordersCopy?.id], depth: 1 });
    expect(stored(ordersCopy?.id)).toMatchObject({
      builtOn: null,
      depth: 0,
      readTables: [{ schema: "public", table: "orders" }],
    });

    // The one copied is as it was, and changing the copy leaves it so.
    const changed = await admin.ok(dashboardRoutes.save, {
      params: { id: copy.id },
      body: { ...documentOf(copy), parameters: [], cards: [], questions: [] },
    });
    expect(changed.cards).toEqual([]);
    expect(await read(admin, original.id)).toEqual(original);
    expect(await answers(analyst, original)).not.toContain("no answer");
  });

  it("takes the name, description and collection chosen for it", async () => {
    const { admin, viewer, ids } = world;
    const chosen = await copyOf(viewer, original, {
      name: "Mine",
      description: "For me.",
      collectionId: ids.viewerPersonal,
    });
    expect(chosen).toMatchObject({
      name: "Mine",
      description: "For me.",
      collectionId: ids.viewerPersonal,
      createdBy: { id: ids.viewer },
    });
    const without = await copyOf(admin, original, {
      name: "Bare",
      description: null,
      collectionId: ids.shared,
    });
    expect(without.description).toBeNull();
  });

  it("shows each person what the one copied shows them", async () => {
    const { admin, viewer, ids } = world;
    const seen = await read(viewer, original.id);
    const copy = await copyOf(viewer, seen, { name: "Mine", collectionId: ids.viewerPersonal });
    // What they are answered is what they may see and do there.
    expect(copy).toEqual(await read(viewer, copy.id));
    // The viewer may not read salaries: the dashboard's own question on them is left out.
    expect(copy.questions.map((question) => question.name).sort()).toEqual([
      "Orders by region",
      "Orders here",
    ]);
    // So is the card of the saved question on them, with the title the dashboard gives it.
    const pay = original.questions.find((question) => question.name === "Pay")?.id;
    const without = (dashboard: Dashboard): Dashboard => ({
      ...dashboard,
      cards: dashboard.cards.filter(
        (card) =>
          card.kind !== "question" || ![pay, ids.salariesQuestion].includes(card.questionId),
      ),
    });
    expect(copy.cards.map(shape)).toEqual(without(seen).cards.map(shape));
    const theirs = await answers(viewer, copy);
    expect(theirs).toEqual(await answers(viewer, without(seen)));
    expect(theirs.filter(Array.isArray)).toHaveLength(3);

    // Someone who may read salaries sees no more on it than the copier.
    const whole = await read(admin, copy.id);
    expect(whole.cards.map(shape)).toEqual(without(original).cards.map(shape));
    expect(await answers(admin, whole)).toEqual(await answers(admin, without(original)));

    // The copy is theirs to change.
    const saved = await viewer.ok(dashboardRoutes.save, {
      params: { id: copy.id },
      body: { ...documentOf(copy), name: "Mine, renamed" },
    });
    expect(saved.revision).toBe(2);
    expect((await read(admin, copy.id)).cards.map(shape)).toEqual(whole.cards.map(shape));
  });

  it("starts a history of its own, and brings no link or subscription", async () => {
    const { admin, server, ids } = world;
    const { db } = server.services;
    await sharing(admin);
    await makeLink(admin, { kind: "dashboard", id: original.id });
    const person = (await admin.me()).user.id;
    await db.insert(subscriptions).values({
      id: newId(),
      ownerId: person,
      spec: {
        version: 1,
        channel: "email",
        item: { kind: "dashboard", id: original.id },
        tabId: null,
        parameters: {},
        schedule: { frequency: "daily", hour: 8, minute: 0 },
        people: [person],
        groups: [],
        csv: false,
      },
      zone: "UTC",
      settledAt: server.clock.now(),
      nextAt: new Date("2099-01-01T08:00:00Z"),
    });
    const copy = await copyOf(admin, original, { name: "Alone", collectionId: ids.shared });
    const links = (id: string) =>
      admin.ok(publicLinkRoutes.list, { query: { kind: "dashboard", id } });
    expect((await links(original.id)).links).toHaveLength(1);
    expect((await links(copy.id)).links).toEqual([]);
    const sent = await db.select({ spec: subscriptions.spec }).from(subscriptions);
    expect(sent.map(({ spec }) => spec.item.id)).toEqual([original.id]);

    const history = await admin.ok(historyRoutes.list, {
      params: { kind: "dashboard", id: copy.id },
      query: {},
    });
    expect(history.entries).toHaveLength(1);
    const written = await db
      .select({ id: revisions.entityId, revision: revisions.revision })
      .from(revisions)
      .where(
        inArray(
          revisions.entityId,
          copy.questions.map((question) => question.id),
        ),
      );
    expect(written.map((row) => row.revision)).toEqual([1, 1, 1]);
    const events = await db
      .select({ action: auditEvents.action, details: auditEvents.details })
      .from(auditEvents)
      .where(eq(auditEvents.entityId, copy.id));
    expect(events).toEqual([
      {
        action: "dashboard.create",
        details: expect.objectContaining({ copyOf: original.id, collectionId: ids.shared }),
      },
    ]);
  });
});

/**
 * What a copy does with each column of the rows it is made of: carries what
 * the first one has, or has its own. A column added to one of these tables is
 * in neither list until it is decided here and in `content/copies.ts`.
 */
const STAMPS = [
  "revision",
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt",
  "archivedAt",
  "archivedBy",
];
const COLUMNS = [
  {
    name: "dashboards",
    table: dashboards,
    carried: ["description", "parameters"],
    own: ["id", "collectionId", "name", "sortKey", ...STAMPS],
  },
  {
    name: "dashboardTabs",
    table: dashboardTabs,
    carried: ["name", "position"],
    own: ["id", "dashboardId"],
  },
  {
    name: "dashboardCards",
    table: dashboardCards,
    carried: ["kind", "x", "y", "w", "h", "content", "overrides", "wiring"],
    own: ["id", "dashboardId", "tabId", "questionId"],
  },
  {
    name: "questions",
    table: questions,
    carried: [
      "collectionId",
      "name",
      "sortKey",
      "description",
      "datasourceId",
      "queryType",
      "readTables",
      "visualization",
      "resultColumns",
    ],
    // What names the questions copied with it names their copies. One in SQL names columns by its
    // own id, so its chart and columns are its copy's (`sql-question-kept.test.ts`).
    own: ["id", "dashboardId", "query", "readsBasis", "builtOn", "depth", ...STAMPS],
  },
] as const;

describe("the rows of a copy", () => {
  it.each(COLUMNS)("have each column decided ($name)", ({ table, carried, own }) => {
    expect(
      Object.keys(getTableColumns(table)).sort(),
      "Decide whether a copy of a dashboard carries the new column.",
    ).toEqual([...carried, ...own].sort());
  });

  it("carry those, and start their own story", async () => {
    const { admin, ids, server } = world;
    const { db } = server.services;
    const analyst = (await world.analyst.me()).user.id;
    // The first one's story: made and changed by someone else, some revisions ago.
    const stamps = { createdBy: analyst, updatedBy: analyst };
    await db.update(questions).set(stamps).where(eq(questions.dashboardId, original.id));
    const copy = await copyOf(admin, original, { name: "Story", collectionId: ids.shared });
    const rowsOf = async (id: string) => ({
      dashboards: await db.select().from(dashboards).where(eq(dashboards.id, id)),
      dashboardTabs: await db
        .select()
        .from(dashboardTabs)
        .where(eq(dashboardTabs.dashboardId, id))
        .orderBy(asc(dashboardTabs.position)),
      dashboardCards: await db
        .select()
        .from(dashboardCards)
        .where(eq(dashboardCards.dashboardId, id))
        .orderBy(asc(dashboardCards.y)),
      questions: await db
        .select()
        .from(questions)
        .where(eq(questions.dashboardId, id))
        .orderBy(asc(questions.name)),
    });
    const [first, second] = [await rowsOf(original.id), await rowsOf(copy.id)];
    const me = (await admin.me()).user.id;
    for (const { name, carried, own } of COLUMNS) {
      const of = (rows: readonly Record<string, unknown>[], columns: readonly string[]) =>
        rows.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
      expect(first[name].length, name).toBeGreaterThan(0);
      expect(of(second[name], carried), name).toEqual(of(first[name], carried));
      if (!own.some((column) => column === "revision")) continue;
      for (const row of second[name]) {
        expect(row, name).toMatchObject({
          revision: 1,
          createdBy: me,
          updatedBy: me,
          archivedAt: null,
          archivedBy: null,
        });
      }
    }
  });
});

/** Everything a copy writes, counted. */
async function counted() {
  const [row] = rowsOf(
    await world.server.services.db.execute(sql`select
      (select count(*)::int from dashboards) as dashboards,
      (select count(*)::int from dashboard_tabs) as tabs,
      (select count(*)::int from dashboard_cards) as cards,
      (select count(*)::int from questions) as questions,
      (select count(*)::int from revisions) as revisions`),
  );
  return { ...row };
}

describe("who may copy a dashboard, and where to", () => {
  it("asks for sight of the dashboard and a place the person may add to", async () => {
    const { admin, analyst, seller, viewer, ids, server } = world;
    const own = async (client: TestClient) => (await client.me()).user.personalCollectionId;
    const board = async (name: string, collectionId: string) =>
      admin.ok(dashboardRoutes.create, { body: { name, collectionId } });
    const finance = await board("Finance", ids.finance);
    const personal = await board("Private", await own(analyst));
    const trashed = await board("Trashed", ids.shared);
    await admin.ok(dashboardRoutes.trash, {
      params: { id: trashed.id },
      body: { revision: trashed.revision },
    });
    const binned = await admin.ok(collectionRoutes.create, {
      body: { name: "Binned", parentId: ids.shared },
    });
    const inBin = await board("In the bin", binned.id);
    await admin.ok(collectionRoutes.trash, {
      params: { id: binned.id },
      body: { revision: binned.revision },
    });
    const nowhere = newId();
    const shared = { id: original.id, revision: original.revision };
    const inTrash = { id: trashed.id, revision: trashed.revision + 1 };

    const table: {
      what: string;
      who: TestClient;
      of: { id: string; revision: number };
      into: string;
      /** The answer: copied, or its status, its code, and whether it names the place. */
      answer: "copied" | [number, string, "place" | "dashboard"];
    }[] = [
      {
        what: "a viewer, into their own items",
        who: viewer,
        of: shared,
        into: ids.viewerPersonal,
        answer: "copied",
      },
      {
        what: "a seller, into the collection they may add to",
        who: seller,
        of: shared,
        into: ids.salesTeam,
        answer: "copied",
      },
      {
        what: "an analyst, of a dashboard they may see and not change",
        who: analyst,
        of: finance,
        into: await own(analyst),
        answer: "copied",
      },
      {
        what: "a viewer, into a collection they may only see",
        who: viewer,
        of: shared,
        into: ids.shared,
        answer: [403, "forbidden", "place"],
      },
      {
        what: "an analyst, back into a collection they may only see",
        who: analyst,
        of: finance,
        into: ids.finance,
        answer: [403, "forbidden", "place"],
      },
      {
        what: "a viewer, into a collection they may not see",
        who: viewer,
        of: shared,
        into: ids.finance,
        answer: [404, "not-found", "place"],
      },
      {
        what: "a viewer, into a collection that is not there",
        who: viewer,
        of: shared,
        into: nowhere,
        answer: [404, "not-found", "place"],
      },
      {
        what: "an administrator, into a collection in the trash",
        who: admin,
        of: shared,
        into: binned.id,
        answer: [409, "conflict", "place"],
      },
      {
        what: "a viewer, of a dashboard in a collection they may not see",
        who: viewer,
        of: finance,
        into: ids.viewerPersonal,
        answer: [404, "not-found", "dashboard"],
      },
      {
        what: "a viewer, of a dashboard in someone else's items",
        who: viewer,
        of: personal,
        into: ids.viewerPersonal,
        answer: [404, "not-found", "dashboard"],
      },
      {
        what: "a viewer, of a dashboard that is not there",
        who: viewer,
        of: { id: nowhere, revision: 1 },
        into: ids.viewerPersonal,
        answer: [404, "not-found", "dashboard"],
      },
      {
        what: "an administrator, of a dashboard in the trash",
        who: admin,
        of: inTrash,
        into: ids.shared,
        answer: [409, "conflict", "dashboard"],
      },
      {
        what: "an administrator, of a dashboard in a collection in the trash",
        who: admin,
        of: inBin,
        into: ids.shared,
        answer: [409, "conflict", "dashboard"],
      },
      {
        what: "nobody signed in",
        who: server.client(),
        of: shared,
        into: ids.shared,
        answer: [401, "unauthenticated", "dashboard"],
      },
    ];
    for (const { what, who, of, into, answer } of table) {
      const before = await counted();
      const result = await who.call(dashboardRoutes.copy, {
        params: { id: of.id },
        body: { revision: of.revision, name: "Copied", collectionId: into },
      });
      const after = await counted();
      if (answer === "copied") {
        expect({ what, status: result.status }).toEqual({ what, status: 200 });
        expect(after.dashboards, what).toBe(Number(before.dashboards) + 1);
        continue;
      }
      const [status, code, names] = answer;
      const { error } = result.body as { error?: { code: string; details?: object } };
      expect({ what, status: result.status, code: error?.code }).toEqual({ what, status, code });
      expect(error?.details ?? {}, what).toEqual(names === "place" ? { collectionId: into } : {});
      expect(after, what).toEqual(before);
    }
  });

  it("refuses a revision that is not the latest, and copies nothing", async () => {
    const { admin, viewer, ids } = world;
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Moving on", collectionId: ids.shared },
    });
    await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: { ...documentOf(made), name: "Moved on" },
    });
    const before = await counted();
    const error = await viewer.fails(
      dashboardRoutes.copy,
      {
        params: { id: made.id },
        body: { revision: 1, name: "Copied", collectionId: ids.viewerPersonal },
      },
      "conflict",
    );
    expect(error.message).toMatch(/^Someone saved this dashboard since you opened it\./);
    expect(await counted()).toEqual(before);
  });

  it("refuses one too large to be saved, and makes the largest that can be", async () => {
    const { admin, ids } = world;
    const source = await admin.ok(dashboardRoutes.create, {
      body: {
        name: "Notes",
        description: null,
        collectionId: ids.shared,
        parameters: [],
        tabs: [],
        cards: Array.from({ length: 52 }, (_, row) => ({
          id: newId(),
          kind: "text" as const,
          tabId: null,
          x: 0,
          y: row * 4,
          w: 6,
          h: 4,
          text: "a".repeat(20_000),
        })),
      },
    });
    const { questions: _none, ...document } = documentOf(source);
    // What is left for a description: its characters and quotes, in place of a null.
    const room = MAX_DASHBOARD_BYTES - documentBytes(document) + 4 - 2;
    const copying = (length: number) => ({
      params: { id: source.id },
      body: {
        revision: 1,
        name: "Again",
        description: "b".repeat(length),
        collectionId: ids.shared,
      },
    });
    const before = await counted();
    const refused = await admin.fails(dashboardRoutes.copy, copying(room + 1), "invalid-request");
    expect(refused.message).toBe(
      "This copy is too large to save: it takes 1,025 KB, and a dashboard can take up to 1,024 KB. Give it a shorter description.",
    );
    expect(await counted()).toEqual(before);
    const { dashboard: copy } = await admin.ok(dashboardRoutes.copy, copying(room));
    const again = await admin.ok(dashboardRoutes.save, {
      params: { id: copy.id },
      body: documentOf(copy),
    });
    expect(again.revision).toBe(2);
  });

  it("copies nothing of a dashboard with a question this version cannot read", async () => {
    const { admin, ids, server } = world;
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "From later", collectionId: ids.shared },
    });
    const later = await addOwnedQuestion(admin, made.id, { name: "Later", query: world.orders() });
    await server.services.db.execute(sql`
      update questions set query = jsonb_set(query, '{version}', '99') where id = ${later.id}::uuid`);
    const before = await counted();
    const error = await admin.fails(
      dashboardRoutes.copy,
      {
        params: { id: made.id },
        body: { revision: later.dashboard.revision, name: "Copied", collectionId: ids.shared },
      },
      "unsupported",
    );
    expect(error.message).toBe(
      "This dashboard was saved by a newer version of Novi. Update Novi to open it.",
    );
    expect(await counted()).toEqual(before);
  });
});
