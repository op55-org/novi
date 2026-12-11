import {
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  newId,
  type Parameter,
  type ParameterTarget,
  permissionRoutes,
  type Query,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queryExecutionInputs } from "../src/db/schema.ts";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { runEvents } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * A dashboard's filters on a card whose question reads several data
 * sources: wired as on any card, judged by the save's rule on every
 * source, applied before the question is planned, and their choices
 * listed from one input alone at its own source, never by running the
 * combination.
 */

let world: CombinedWorld;
/** What value lists compiled: their kind, their data source, and the sources of what they read. */
const lists: { datasourceId: string | null; read: string[] }[] = [];
beforeAll(async () => {
  world = await buildCombinedWorld();
  world.server.services.pipeline.hooks.add("afterCompile", (view) => {
    if (view.kind === "parameter-values") {
      lists.push({
        datasourceId: view.datasourceId,
        read: [...new Set(view.tables.map((table) => table.datasourceId))],
      });
    }
    return undefined;
  });
}, 120_000);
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

/** Saves a dashboard of one card; the answer of the save, and the card's id. */
async function saveDashboard(
  who: TestClient,
  collectionId: string,
  questionId: string,
  parameters: Parameter[],
  cardWiring: { parameterId: string; target: ParameterTarget }[],
) {
  const created = await who.ok(dashboardRoutes.create, {
    body: { name: "Orders", collectionId },
  });
  const cardId = newId();
  const saved = await who.call(dashboardRoutes.save, {
    params: { id: created.id },
    body: {
      revision: created.revision,
      name: "Orders",
      description: null,
      parameters,
      tabs: [],
      cards: [
        {
          id: cardId,
          tabId: null,
          kind: "question",
          questionId,
          x: 0,
          y: 0,
          w: 6,
          h: 4,
          wiring: cardWiring,
        },
      ],
    },
  });
  return { id: created.id, cardId, saved };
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

  it("lists a column of the first input from that input alone, at its source", async () => {
    const listed = await choices(world.clients.viewer, "status");
    expect(listed).toMatchObject({ truncated: false, someFailed: false });
    expect(listed.values).toEqual([{ value: "open" }, { value: "paid" }, { value: "void" }]);
    // From the field's profile, which holds the whole table's values: nothing ran.
    expect(lists).toEqual([]);
  });

  it("lists a column of the joined input from its table alone, at its source", async () => {
    const listed = await choices(world.clients.viewer, "country");
    expect(listed.values).toEqual([{ value: "Chile" }, { value: "India" }, { value: "Sweden" }]);
    expect(lists).toEqual([]);
    // The other filters do not narrow a joined input's list.
    const narrowed = await choices(world.clients.viewer, "country", { status: "void" });
    expect(narrowed.values).toHaveLength(3);
  });

  it("narrows the first input's list by the filters wired to what it reads, and no others", async () => {
    const paid = await choices(world.clients.viewer, "status", { status: "void" });
    // Its own value does not narrow it.
    expect(paid.values).toHaveLength(3);
    const inIndia = await choices(world.clients.viewer, "status", { country: "India" });
    // Country is read where the sources are combined: the input's list is not narrowed by it.
    expect(inIndia.values).toHaveLength(3);
  });

  it("lists a column of an input under the person's row policy, as a run at its source alone", async () => {
    const listed = await choices(world.clients.regional, "status");
    // Orders of customers 1 and 2: paid, paid, open, from a run at Shop alone.
    expect(listed.values).toEqual([{ value: "open" }, { value: "paid" }]);
    expect(lists).toEqual([{ datasourceId: world.ids.shop, read: [world.ids.shop] }]);
    const countries = await choices(world.clients.regional, "country");
    expect(countries.values).toHaveLength(3);
  });

  it("lists nothing of a column computed where the sources are combined", async () => {
    const listed = await choices(world.clients.viewer, "grouped");
    expect(listed).toEqual({ values: [], truncated: false, timedOut: false, someFailed: false });
    expect(lists).toEqual([]);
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
