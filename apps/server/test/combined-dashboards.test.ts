import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
  newId,
  type Parameter,
  type ParameterTarget,
  permissionRoutes,
  type Query,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  visitorRoutes,
} from "@novi/core";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { queryExecutionInputs, queryExecutions } from "../src/db/schema.ts";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { makeLink, sharing, answer as visitorAnswer } from "./support/public-links.ts";
import { rawRequest, runEvents, runResult } from "./support/sample-world.ts";
import { makeGroup, type TestClient } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * A dashboard's filters on a card whose question reads several data
 * sources: wired as on any card, judged by the save's rule on every
 * source, applied before the question is planned, and their choices listed
 * as on one data source, from the question cut at the column's step, only
 * for a card the person may run.
 */

let world: CombinedWorld;
/** What value lists compiled: their data source, and the sources of what they read. */
const lists: { datasourceId: string | null; read: string[] }[] = [];
/** The runs of value lists that compiled, in order. */
const listRuns: string[] = [];
beforeAll(async () => {
  world = await buildCombinedWorld({ cacheTtlSeconds: 300 });
  world.server.services.pipeline.hooks.add("afterCompile", (view) => {
    if (view.kind === "parameter-values") {
      listRuns.push(view.runId);
      lists.push({
        datasourceId: view.datasourceId,
        read: [...new Set(view.tables.map((table) => table.datasourceId))],
      });
    }
    return undefined;
  });
});
afterAll(() => world?.stop());

/** Orders of Shop with their customers of Shop copy, a step grouping them by country after. */
const ordersWithCustomers = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "c",
          strategy: "left",
          source: world.joined("copy", "customers"),
          on: call("=", [col("customer_id"), col("id", { join: "c" })]),
        },
      ],
      fields: [col("id"), col("status"), col("country", { join: "c" })],
    },
    {
      breakouts: [{ name: "country", expr: col("c__country") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

/** Orders of Swedish customers, the customers of Shop itself or of Shop copy. */
const swedishOrders = (customers: "shop" | "copy"): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "c",
          strategy: "inner",
          source:
            customers === "shop"
              ? { type: "table", schema: null, table: "customers" }
              : world.joined("copy", "customers"),
          on: call("=", [col("customer_id"), col("id", { join: "c" })]),
        },
      ],
      filters: [call("=", [col("country", { join: "c" }), lit("Sweden")])],
      fields: [col("id"), col("status"), col("name", { join: "c" }), col("country", { join: "c" })],
    },
  ],
});

/** Orders of Shop whose account at Ledger is of the tier `gold`. */
const goldOrders = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "a",
          strategy: "inner",
          source: world.joined("ledger", "accounts"),
          on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
        },
      ],
      filters: [call("=", [col("tier", { join: "a" }), lit("gold")])],
      fields: [col("id"), col("status"), col("tier", { join: "a" })],
    },
  ],
});

const text = (id: string, name: string): Parameter => ({
  id,
  name,
  slug: id,
  type: "text",
  values: { source: "targets" },
});
const status = text("status", "Status");
const country = text("country", "Country");
const grouped = text("grouped", "Grouped country");
const at = (stage: number, column: ReturnType<typeof col>): ParameterTarget => ({
  type: "column",
  stage,
  column,
});
const wiring = [
  { parameterId: "status", target: at(0, col("status")) },
  { parameterId: "country", target: at(0, col("country", { join: "c" })) },
  { parameterId: "grouped", target: at(1, col("c__country")) },
];

async function saveQuestion(who: TestClient, collectionId: string, query: Query) {
  return (
    await who.ok(questionRoutes.create, {
      body: { name: "Orders by country", collectionId, query },
    })
  ).id;
}

/** Saves a dashboard of cards, each a question with its wiring; the answer of the save, and the cards' ids. */
async function saveCards(
  who: TestClient,
  collectionId: string,
  parameters: Parameter[],
  cards: { questionId: string; wiring: { parameterId: string; target: ParameterTarget }[] }[],
) {
  const created = await who.ok(dashboardRoutes.create, {
    body: { name: "Orders", collectionId },
  });
  const cardIds = cards.map(() => newId());
  const saved = await who.call(dashboardRoutes.save, {
    params: { id: created.id },
    body: {
      revision: created.revision,
      name: "Orders",
      description: null,
      parameters,
      tabs: [],
      cards: cards.map((card, index) => ({
        id: cardIds[index] ?? newId(),
        tabId: null,
        kind: "question" as const,
        questionId: card.questionId,
        x: 0,
        y: index * 4,
        w: 6,
        h: 4,
        wiring: card.wiring,
      })),
    },
  });
  return { id: created.id, cardIds, saved };
}

/** Saves a dashboard of one card; the answer of the save, and the card's id. */
async function saveDashboard(
  who: TestClient,
  collectionId: string,
  questionId: string,
  parameters: Parameter[],
  cardWiring: { parameterId: string; target: ParameterTarget }[],
) {
  const made = await saveCards(who, collectionId, parameters, [{ questionId, wiring: cardWiring }]);
  return { id: made.id, cardId: made.cardIds[0] ?? "", saved: made.saved };
}

/** A filter's choices as the route answers them: its status, and the values or the error's code. */
async function choicesOf(
  who: TestClient,
  dashboardId: string,
  parameterId: string,
  parameters: Record<string, string> = {},
) {
  const answer = await who.call(runRoutes.parameterValues, {
    params: { id: dashboardId, parameterId },
    body: { parameters },
  });
  if (answer.status !== 200) {
    const body = answer.body as { error?: { code?: string } };
    return { status: answer.status, code: body.error?.code };
  }
  const body = answer.body as { values: { value: unknown }[]; someFailed: boolean };
  return {
    status: 200,
    values: body.values.map((value) => value.value),
    someFailed: body.someFailed,
  };
}

describe("a dashboard's filter on a card over several data sources", () => {
  let dashboard: { id: string; cardId: string };
  beforeAll(async () => {
    const questionId = await saveQuestion(
      world.clients.admin,
      world.ids.shared,
      ordersWithCustomers(),
    );
    const made = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      questionId,
      [status, country, grouped],
      wiring,
    );
    expect(made.saved.status).toBe(200);
    dashboard = made;
  });

  const choices = async (
    who: TestClient,
    parameterId: string,
    parameters: Record<string, string> = {},
  ) => {
    lists.length = 0;
    return who.ok(runRoutes.parameterValues, {
      params: { id: dashboard.id, parameterId },
      body: { parameters },
    });
  };

  it("lists what the question cut at the column's step holds, as on one data source", async () => {
    const one = await saveQuestion(world.clients.admin, world.ids.shared, swedishOrders("shop"));
    const two = await saveQuestion(world.clients.admin, world.ids.shared, swedishOrders("copy"));
    const name = text("name", "Name");
    const wires = [
      { parameterId: "name", target: at(0, col("name", { join: "c" })) },
      { parameterId: "country", target: at(0, col("country", { join: "c" })) },
      { parameterId: "status", target: at(0, col("status")) },
    ];
    const listed: Record<string, unknown> = {};
    for (const [label, questionId] of [
      ["one", one],
      ["two", two],
    ] as const) {
      const made = await saveDashboard(
        world.clients.admin,
        world.ids.shared,
        questionId,
        [name, country, status],
        wires,
      );
      for (const parameterId of ["name", "country", "status"]) {
        listed[`${label} ${parameterId}`] = await choicesOf(
          world.clients.viewer,
          made.id,
          parameterId,
        );
      }
    }
    const ok = (values: unknown[]) => ({ status: 200, values, someFailed: false });
    // Orders 1 and 2 of Ada and 4 of Cy: the customers the question shows, and only them.
    expect(listed).toEqual({
      "one name": ok(["Ada", "Cy"]),
      "one country": ok(["Sweden"]),
      "one status": ok(["paid"]),
      "two name": ok(["Ada", "Cy"]),
      "two country": ok(["Sweden"]),
      "two status": ok(["paid"]),
    });
  });

  it("lists a joined input's column only as the question's rows hold it", async () => {
    const questionId = await saveQuestion(world.clients.admin, world.ids.shared, goldOrders());
    const tier = text("tier", "Tier");
    const made = await saveDashboard(
      world.clients.admin,
      world.ids.shared,
      questionId,
      [tier, status],
      [
        { parameterId: "tier", target: at(0, col("tier", { join: "a" })) },
        { parameterId: "status", target: at(0, col("status")) },
      ],
    );
    // Accounts hold five tiers; the question shows orders of `gold` alone.
    expect(await choicesOf(world.clients.viewer, made.id, "tier")).toEqual({
      status: 200,
      values: ["gold"],
      someFailed: false,
    });
    expect(await choicesOf(world.clients.viewer, made.id, "status")).toEqual({
      status: 200,
      values: ["paid"],
      someFailed: false,
    });
  });

  it("combines the cut where it reads several data sources, narrowed by the other filters up to its step", async () => {
    const listed = await choices(world.clients.viewer, "country");
    expect(listed).toMatchObject({ truncated: false, someFailed: false });
    // Countries of customers with orders: Chile has none.
    expect(listed.values).toEqual([{ value: "India" }, { value: "Sweden" }]);
    expect(lists).toEqual([
      { datasourceId: world.ids.shop, read: [world.ids.shop, world.ids.copy] },
    ]);
    expect((await choices(world.clients.viewer, "country", { status: "void" })).values).toEqual([
      { value: "India" },
    ]);
    // Its own value does not narrow it.
    expect((await choices(world.clients.viewer, "status", { status: "void" })).values).toEqual([
      { value: "open" },
      { value: "paid" },
      { value: "void" },
    ]);
    expect((await choices(world.clients.viewer, "status", { country: "India" })).values).toEqual([
      { value: "open" },
      { value: "void" },
    ]);
    // A column of a later step lists the rows of that step; a filter of a later step does not narrow an earlier one.
    expect((await choices(world.clients.viewer, "grouped", { country: "India" })).values).toEqual([
      { value: "India" },
    ]);
    expect((await choices(world.clients.viewer, "country", { grouped: "India" })).values).toEqual([
      { value: "India" },
      { value: "Sweden" },
    ]);
  });

  it("lists under the person's row policy", async () => {
    const listed = await choices(world.clients.regional, "status");
    // Orders of customers 1 and 2: paid, paid, open.
    expect(listed.values).toEqual([{ value: "open" }, { value: "paid" }]);
    const countries = await choices(world.clients.regional, "country");
    expect(countries.values).toEqual([{ value: "India" }, { value: "Sweden" }]);
  });

  it("reads the statements the card ran, which the cache answers", async () => {
    const card = await runEvents(world.clients.builder, runRoutes.dashboard, {
      params: { id: dashboard.id },
      body: { cardIds: [dashboard.cardId], parameters: {} },
    });
    const result = card.find((event): event is Extract<RunEvent, { type: "result" }> => {
      return event.type === "result";
    });
    if (result === undefined) throw new Error(JSON.stringify(card));
    const inputsOf = (executionId: string) =>
      world.server.services.db
        .select()
        .from(queryExecutionInputs)
        .where(eq(queryExecutionInputs.executionId, executionId))
        .orderBy(asc(queryExecutionInputs.position));
    const ran = await inputsOf(result.result.runId);
    expect(ran.map((input) => input.datasourceId)).toEqual([world.ids.shop, world.ids.copy]);
    for (const parameterId of ["country", "grouped"]) {
      await choices(world.clients.builder, parameterId);
      const listing = listRuns.at(-1);
      if (listing === undefined) throw new Error("The listing did not run.");
      const read = await inputsOf(listing);
      expect([parameterId, read.map((input) => [input.queryHash, input.cacheHit])]).toEqual([
        parameterId,
        ran.map((input) => [input.queryHash, true]),
      ]);
    }
  });

  it("is downloaded from its data sources, not from the inputs its card kept", async () => {
    const query = ordersWithCustomers();
    await runResult(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    const read = async () =>
      (
        await world.server.services.db
          .select({ cacheHit: queryExecutionInputs.cacheHit })
          .from(queryExecutionInputs)
      ).filter((input) => !input.cacheHit).length;
    const before = await read();
    await runResult(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    expect(await read()).toBe(before);
    const file = await rawRequest(world.server, world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query, format: "csv" },
    });
    await file.text();
    expect(file.status).toBe(200);
    expect(await read()).toBe(before + 2);

    // And so is a question over one of them.
    const alone = world.table("shop", "orders");
    for (const kept of [false, true]) {
      const answer = await runResult(world.clients.analyst, runRoutes.adHoc, {
        body: { query: alone },
      });
      expect(answer.fromCache).toBe(kept);
    }
    const orders = await rawRequest(world.server, world.clients.analyst, runRoutes.downloadAdHoc, {
      body: { query: alone, format: "csv" },
    });
    await orders.text();
    const downloads = await world.server.services.db
      .select({ cacheHit: queryExecutions.cacheHit })
      .from(queryExecutions)
      .where(eq(queryExecutions.context, "download"));
    expect(downloads).toEqual([{ cacheHit: false }, { cacheHit: false }]);
  });

  it("applies its filters to the card before the question is planned", async () => {
    const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
      params: { id: dashboard.id },
      body: {
        cardIds: [dashboard.cardId],
        parameters: { status: "paid", country: "Sweden" },
      },
    });
    const result = events.find((event): event is Extract<RunEvent, { type: "result" }> => {
      return event.type === "result";
    });
    if (result === undefined) throw new Error(JSON.stringify(events));
    // Paid orders 1 and 2 of Ada and 4 of Cy, all of Sweden.
    expect(rowsOf(result.result)).toEqual([["Sweden", 3]]);
    const inputs = await world.server.services.db
      .select()
      .from(queryExecutionInputs)
      .where(eq(queryExecutionInputs.executionId, result.result.runId))
      .orderBy(asc(queryExecutionInputs.position));
    // Status moved into the orders' input (5 of 7 are paid); country, under
    // a left join, stays where the sources are combined.
    expect(inputs.map((input) => [input.datasourceId, input.rowCount])).toEqual([
      [world.ids.shop, 5],
      [world.ids.copy, 6],
    ]);
  });
});

describe("a filter's choices of a card the person may not run", () => {
  /** Groups and people beside the world's: `view` on Shop, on Ledger, on Shop's orders alone. */
  const people: Record<"viewShop" | "viewLedger" | "ordersOnly", TestClient> = {} as never;
  const boards: Record<"sameStep" | "laterStep" | "twoSources" | "both", string> = {} as never;
  beforeAll(async () => {
    const { admin } = world.clients;
    const grant = async (datasourceId: string, grants: Omit<DataGrant, "datasourceId">[]) => {
      const current = await admin.ok(permissionRoutes.data, { params: { id: datasourceId } });
      await admin.ok(permissionRoutes.replaceData, {
        params: { id: datasourceId },
        body: {
          revision: current.revision,
          grants: [...current.grants, ...grants.map((each) => ({ ...each, datasourceId }))],
        },
      });
    };
    const groups = {
      viewShop: await makeGroup(admin, "ViewShop"),
      viewLedger: await makeGroup(admin, "ViewLedger"),
      ordersOnly: await makeGroup(admin, "OrdersOnly"),
    };
    const orders = (await tablesWithFields(admin, world.ids.shop)).find(
      (table) => table.name === "orders",
    );
    if (orders === undefined) throw new Error("No orders table.");
    await grant(world.ids.shop, [
      { groupId: groups.viewShop, scope: { kind: "source" }, level: "view" },
      { groupId: groups.ordersOnly, scope: { kind: "table", tableId: orders.id }, level: "view" },
    ]);
    await grant(world.ids.ledger, [
      { groupId: groups.viewLedger, scope: { kind: "source" }, level: "view" },
    ]);
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          ...Object.values(groups).map((groupId) => ({
            groupId,
            collectionId: world.ids.shared,
            level: "view" as const,
          })),
        ],
      },
    });
    for (const [name, groupId] of Object.entries(groups)) {
      people[name as keyof typeof people] = await world.server.addUser(admin, {
        email: `${name.toLowerCase()}@example.com`,
        name,
        groupIds: [groupId],
      });
    }
    const customers = (strategy: "inner") => ({
      alias: "c",
      strategy,
      source: { type: "table" as const, schema: null, table: "customers" },
      on: call("=", [col("customer_id"), col("id", { join: "c" })]),
    });
    const sameStep = await saveQuestion(admin, world.ids.shared, {
      ...world.table("shop", "orders"),
      stages: [{ joins: [customers("inner")] }],
    });
    const laterStep = await saveQuestion(admin, world.ids.shared, {
      ...world.table("shop", "orders"),
      stages: [
        { fields: [col("id"), col("status"), col("customer_id")] },
        { joins: [customers("inner")] },
      ],
    });
    const twoSources = await saveQuestion(admin, world.ids.shared, {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "a",
              strategy: "inner",
              source: world.joined("ledger", "accounts"),
              on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
            },
          ],
        },
      ],
    });
    const byStatus = [{ parameterId: "status", target: at(0, col("status")) }];
    const board = async (questionIds: string[]) => {
      const made = await saveCards(
        admin,
        world.ids.shared,
        [status],
        questionIds.map((questionId) => ({ questionId, wiring: byStatus })),
      );
      expect(made.saved.status).toBe(200);
      return made.id;
    };
    boards.sameStep = await board([sameStep]);
    boards.laterStep = await board([laterStep]);
    boards.twoSources = await board([twoSources]);
    boards.both = await board([sameStep, twoSources]);
  });

  const ok = (values: string[], someFailed = false) => ({ status: 200, values, someFailed });
  const refused = { status: 403, code: "forbidden" };
  const all = ok(["open", "paid", "void"]);
  /** Statuses of orders with an account at Ledger: those of customers 1, 2, and 3. */
  const withAccounts = ok(["open", "paid"]);
  const TABLE: [string, Record<keyof typeof boards, unknown>][] = [
    ["viewer", { sameStep: all, laterStep: all, twoSources: withAccounts, both: all }],
    [
      "viewShop",
      {
        sameStep: all,
        laterStep: all,
        twoSources: refused,
        both: ok(["open", "paid", "void"], true),
      },
    ],
    [
      "shopOnly",
      {
        sameStep: all,
        laterStep: all,
        twoSources: refused,
        both: ok(["open", "paid", "void"], true),
      },
    ],
    ["ordersOnly", { sameStep: refused, laterStep: refused, twoSources: refused, both: refused }],
    ["viewLedger", { sameStep: refused, laterStep: refused, twoSources: refused, both: refused }],
  ];

  it.each(TABLE)("%s is answered as running the card as saved is", async (person, expected) => {
    const who =
      person in people
        ? people[person as keyof typeof people]
        : world.clients[person as "viewer" | "shopOnly"];
    const answered: Record<string, unknown> = {};
    for (const board of Object.keys(boards) as (keyof typeof boards)[]) {
      answered[board] = await choicesOf(who, boards[board], "status");
    }
    expect(answered).toEqual(expected);
  });
});

describe("wiring a filter to a card over several data sources", () => {
  /** A person who may query Shop and Shop copy, and only view Ledger, and edit the Desk collection. */
  let mixed: TestClient;
  let desk: string;
  beforeAll(async () => {
    const { admin } = world.clients;
    desk = (
      await admin.ok(collectionRoutes.create, {
        body: { name: "Desk", parentId: world.ids.shared },
      })
    ).id;
    mixed = await world.server.addUser(admin, { email: "mixed@example.com", name: "Mixed" });
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: desk, level: "edit" },
        ],
      },
    });
    for (const [source, level] of [
      [world.ids.shop, "query"],
      [world.ids.copy, "query"],
      [world.ids.ledger, "view"],
    ] as const) {
      const current = await admin.ok(permissionRoutes.data, { params: { id: source } });
      await admin.ok(permissionRoutes.replaceData, {
        params: { id: source },
        body: {
          revision: current.revision,
          grants: [
            ...current.grants,
            { datasourceId: source, groupId: EVERYONE_GROUP_ID, scope: { kind: "source" }, level },
          ],
        },
      });
    }
  });

  it("is judged by the save's rule on every source it reads", async () => {
    const withLedger: StructuredQuery = {
      ...world.table("shop", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "a",
              strategy: "left",
              source: world.joined("ledger", "accounts"),
              on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
            },
          ],
        },
      ],
    };
    const ledgerCard = await saveQuestion(world.clients.admin, desk, withLedger);
    const statusWire = [{ parameterId: "status", target: at(0, col("status")) }];
    // Querying Shop is not enough: the card reads Ledger too, which they may only view.
    const refused = await saveDashboard(mixed, desk, ledgerCard, [status], statusWire);
    expect(refused.saved.status).toBe(403);
    expect(JSON.stringify(refused.saved.body)).toContain(
      "You may not filter this card by “Status”: that needs permission to query what its question reads.",
    );
    const tierWire = [{ parameterId: "status", target: at(0, col("tier", { join: "a" })) }];
    expect((await saveDashboard(mixed, desk, ledgerCard, [status], tierWire)).saved.status).toBe(
      403,
    );

    const shopCard = await saveQuestion(world.clients.admin, desk, ordersWithCustomers());
    const accepted = await saveDashboard(
      mixed,
      desk,
      shopCard,
      [status, country],
      wiring.slice(0, 2),
    );
    expect(accepted.saved.status).toBe(200);
  });
});

it("freezes the inputs of a public question over two sources", async () => {
  const { admin } = world.clients;
  await sharing(admin);
  const db = new DatabaseSync(world.shopPath);
  try {
    const { services } = world.server;
    const sync = () => syncDatasource(services, world.ids.shop);
    db.exec("CREATE TABLE offices (id INTEGER, city TEXT);INSERT INTO offices VALUES(1,'York')");
    await sync();
    const query: StructuredQuery = {
      ...world.table("copy", "orders"),
      stages: [
        {
          joins: [
            {
              alias: "o",
              strategy: "left",
              source: world.joined("shop", "offices"),
              on: call("=", [col("customer_id"), col("id", { join: "o" })]),
            },
          ],
        },
      ],
    };
    const { id } = await admin.ok(questionRoutes.create, {
      body: { collectionId: world.ids.shared, name: "By office", query },
    });
    const link = await makeLink(admin, { kind: "question", id });
    db.exec(
      "ALTER TABLE offices ADD internal_note TEXT;UPDATE offices SET internal_note='private',city='Leeds'",
    );
    await sync();
    const visitor = world.server.client();
    const { publicationId } = await visitor.ok(visitorRoutes.page, {}, link.options);
    const result = JSON.stringify(await visitorAnswer(visitor, link, publicationId, publicationId));
    expect(result).toContain("Leeds");
    expect(result).not.toMatch(/internal_note|private/);
  } finally {
    db.close();
  }
});
