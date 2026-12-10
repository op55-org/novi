import type { Client } from "@modelcontextprotocol/client";
import {
  AUTO_VISUALIZATION,
  call,
  datasourceRoutes,
  metadataRoutes,
  newId,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * A data source, or a table of one, that the caller may not use answers as
 * an id that names nothing: access is decided before the source is looked
 * for, so neither its existence nor its engine is told. For a token
 * limited to other sources, for a person with no grant on it through any
 * token, and for that person on the app's own routes, which share the code.
 */

const NOTHING = "00000000-0000-7000-8000-00000000dead";

let world: SampleWorld;
/** A source the analyst may query, outside the token limited to Shop. */
let other = "";
/** A table of it. */
let otherOrders = "";
/** A source the analyst has no grant on. */
let closed = "";
let closedOrders = "";
let onShop: Client;
let unlimited: Client;

const counted = (datasourceId: string): StructuredQuery => ({
  ...world.table("orders"),
  datasourceId,
  stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
});
const native = (datasourceId: string, language = "sql") => ({
  type: "native" as const,
  version: 1 as const,
  datasourceId,
  language,
  text: "SELECT 1",
  tags: [],
});

beforeAll(async () => {
  world = await buildSampleWorld();
  const { admin, analyst } = world.clients;
  await turnOnAgents(admin, { results: "rows" });
  for (const [name, access] of [
    ["Other", "query"],
    ["Closed", "none"],
  ] as const) {
    const made = await admin.ok(datasourceRoutes.create, {
      body: { name, engine: "sqlite", settings: { path: world.samplePath }, access },
    });
    await world.server.services.jobs.runDue();
    const listed = await admin.ok(metadataRoutes.tables, { params: { id: made.id } });
    const orders = listed.tables.find((each) => each.name === "orders")?.id ?? "";
    if (name === "Other") [other, otherOrders] = [made.id, orders];
    else [closed, closedOrders] = [made.id, orders];
  }
  const all = ["data:read", "data:sql", "drafts:write"] as const;
  onShop = await connect(
    world.server,
    (await makeToken(analyst, [...all], { dataSourceIds: [world.ids.source] })).secret,
  );
  unlimited = await connect(world.server, (await makeToken(analyst, [...all])).secret);
});

afterAll(async () => {
  await onShop?.close();
  await unlimited?.close();
  await world?.stop();
});

const answer = async (client: Client, name: string, args: Record<string, unknown>) =>
  JSON.stringify(structured(await client.callTool({ name, arguments: args })));

/** Each way a tool names a source or a table, for a source id and a table id. */
const cases: [string, string, (source: string, table: string) => Record<string, unknown>][] = [
  ["list_tables", "list_tables", (source) => ({ dataSourceId: source })],
  ["describe_table", "describe_table", (_source, table) => ({ tableId: table })],
  ["check_query, built", "check_query", (source) => ({ query: counted(source) })],
  ["check_query, SQL", "check_query", (source) => ({ query: native(source) })],
  [
    "check_query, in a language the engine does not take",
    "check_query",
    (source) => ({ query: native(source, "influxql") }),
  ],
  ["run_query, built", "run_query", (source) => ({ query: counted(source) })],
  ["run_query, SQL", "run_query", (source) => ({ query: native(source) })],
  ["draft_question", "draft_question", (source) => ({ name: "x", query: counted(source) })],
  [
    "draft_dashboard with its own question",
    "draft_dashboard",
    (source) => {
      const id = `${source.slice(0, 24)}aaaaaaaaaaaa`;
      return {
        name: "x",
        cards: [
          { id: newId(), tabId: null, kind: "question", questionId: id, x: 0, y: 0, w: 6, h: 4 },
        ],
        questions: [
          {
            id,
            name: "q",
            description: null,
            query: counted(source),
            visualization: AUTO_VISUALIZATION,
          },
        ],
      };
    },
  ],
];

describe("a source outside a token's limit", () => {
  for (const [what, tool, args] of cases) {
    it(`${what}: as an id that names nothing`, async () => {
      const outside = await answer(onShop, tool, args(other, otherOrders));
      expect(outside).not.toMatch(/"rows":\[\[/);
      expect(outside).toBe(await answer(onShop, tool, args(NOTHING, NOTHING)));
    });
  }
});

describe("a source the person has no grant on", () => {
  for (const [what, tool, args] of cases) {
    it(`${what}: as an id that names nothing`, async () => {
      expect(await answer(unlimited, tool, args(closed, closedOrders))).toBe(
        await answer(unlimited, tool, args(NOTHING, NOTHING)),
      );
    });
  }

  it("on the app's own routes, too", async () => {
    const { analyst } = world.clients;
    const pairs = [
      () => [
        analyst.call(metadataRoutes.tables, { params: { id: closed } }),
        analyst.call(metadataRoutes.tables, { params: { id: NOTHING } }),
      ],
      () => [
        analyst.call(metadataRoutes.tableList, { params: { id: closed }, query: {} }),
        analyst.call(metadataRoutes.tableList, { params: { id: NOTHING }, query: {} }),
      ],
      () => [
        analyst.call(metadataRoutes.table, { params: { id: closedOrders } }),
        analyst.call(metadataRoutes.table, { params: { id: NOTHING } }),
      ],
      () => [
        analyst.call(runRoutes.adHoc, { body: { query: counted(closed) } }),
        analyst.call(runRoutes.adHoc, { body: { query: counted(NOTHING) } }),
      ],
      () => [
        analyst.call(runRoutes.adHoc, { body: { query: native(closed, "influxql") } }),
        analyst.call(runRoutes.adHoc, { body: { query: native(NOTHING, "influxql") } }),
      ],
    ];
    for (const pair of pairs) {
      const [seen, none] = await Promise.all(pair());
      if (!seen || !none) throw new Error("A pair of calls is missing.");
      expect(seen.status).toBe(none.status);
      // A run's own id is its own.
      const told = (body: unknown) =>
        JSON.stringify(body).replace(/runId\\?":\\?"[^"\\]+/g, "runId");
      expect(told(seen.body)).toBe(told(none.body));
    }
  });
});
