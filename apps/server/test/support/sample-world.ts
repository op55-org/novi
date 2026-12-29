import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSampleDatabase, sqliteDriver } from "@novi/connectors";
import {
  attr,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  datasourceRoutes,
  type ErrorBody,
  EVERYONE_GROUP_ID,
  lit,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ResultAssembler,
  type ResultSet,
  ROOT_COLLECTION_ID,
  type RouteContract,
  type RouteInput,
  type RunEvent,
  routeUrl,
  runEventSchema,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import type { FunctionRegistry } from "@novi/query";
import { sqlite } from "@novi/sql";
import { expect } from "vitest";
import type { ToolRegistry } from "../../src/agents/registry.ts";
import type { ChannelRegistry } from "../../src/channels/registry.ts";
import type { EngineDefinition } from "../../src/engines.ts";
import type { RunLimits } from "../../src/pipeline/limits.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  ORIGIN,
  type TestClient,
  type TestServer,
} from "./server.ts";
import { tablesWithFields } from "./tables.ts";

/**
 * An organization over the real SQLite driver and the sample database, for
 * pipeline tests. The sample is made for the server clock's start, so its
 * three years of history end the day before.
 *
 * | Person | Groups | Data | Content |
 * | --- | --- | --- | --- |
 * | admin | Administrators | everything | everything |
 * | analyst | Analysts | `query` and SQL on the source | `edit` everywhere |
 * | builder | Builders | `query` on the source | `view` on Shared |
 * | viewer | Viewers | `view` on the source | `view` on Shared |
 * | contentOnly | Readers | none | `view` on Shared |
 * | dataOnly | Querying | `query` on the source | none |
 * | nobody | (Everyone only) | none | none |
 * | regional | Regional | `query`, but customers only of their `country` and orders only of their `customer_ids` | `view` on Shared |
 * | regionalUnion | Regional | as regional, with two countries | `view` on Shared |
 * | regionalMissing | Regional | as regional, without the attributes | `view` on Shared |
 * | regionalLifted | Regional and Builders | Builders' grant has no policy, which lifts Regional's | `view` on Shared |
 * | ordersOnly | OrdersOnly | `query` on orders, nothing else | `view` on Shared |
 *
 * Finance is a collection only Analysts may see.
 */
export interface SampleWorld {
  server: TestServer;
  /** The sample database, for computing expected answers directly. */
  sample: DatabaseSync;
  /** Where the sample database's file is, for tests that change it. */
  samplePath: string;
  clients: Record<Person, TestClient>;
  ids: {
    source: string;
    shared: string;
    finance: string;
    regionalGroup: string;
    fields: Record<string, string>;
    questions: Record<SavedName, string>;
    dashboard: string;
    cards: Record<CardName, string>;
  };
  /** The country regional sees, the two regionalUnion sees, and their customers' ids. */
  country: string;
  countries: [string, string];
  table(name: string): StructuredQuery;
  native(text: string, tags?: Extract<Query, { type: "native" }>["tags"]): Query;
  stop(): Promise<void>;
}

export type Person =
  | "admin"
  | "analyst"
  | "builder"
  | "viewer"
  | "contentOnly"
  | "dataOnly"
  | "nobody"
  | "regional"
  | "regionalUnion"
  | "regionalMissing"
  | "regionalLifted"
  | "ordersOnly";

export type SavedName =
  | "byStatus"
  | "plainOrders"
  | "native"
  | "onByStatus"
  | "onNative"
  | "byCountryVia"
  | "byCountryJoin"
  | "finance";

export type CardName =
  | "byStatus"
  | "native"
  | "finance"
  | "byStatusAgain"
  | "byCountryVia"
  | "recent";

/** When the test server's clock starts, and so the day after the sample's last. */
export const CLOCK_START = new Date("2026-03-02T09:00:00Z");

export async function buildSampleWorld(
  options: {
    runLimits?: Partial<RunLimits>;
    channels?: ChannelRegistry;
    tools?: ToolRegistry;
    functions?: FunctionRegistry;
    engines?: EngineDefinition[];
    env?: Record<string, string>;
  } = {},
): Promise<SampleWorld> {
  const dir = mkdtempSync(join(tmpdir(), "novi-pipeline-"));
  const path = join(dir, "sample.sqlite");
  await createSampleDatabase(path, { now: CLOCK_START.getTime() });
  const sample = new DatabaseSync(path, { readOnly: true });
  const server = await createTestServer({
    engines: options.engines ?? [{ driver: sqliteDriver(), dialect: sqlite }],
    ...(options.runLimits ? { runLimits: options.runLimits } : {}),
    ...(options.channels ? { channels: options.channels } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.functions ? { functions: options.functions } : {}),
  });
  const admin = await server.setupAdmin();

  const source = await admin.ok(datasourceRoutes.create, {
    // Off: what a test asks reaches the engine. One about the cache sets a lifetime.
    body: {
      name: "Shop",
      engine: "sqlite",
      settings: { path },
      access: "none",
      cacheTtlSeconds: null,
    },
  });
  await server.services.jobs.runDue();
  const tables = await tablesWithFields(admin, source.id);
  const tableId = (name: string) => {
    const found = tables.find((table) => table.name === name);
    if (!found) throw new Error(`The sample has no table ${name}.`);
    return found.id;
  };
  const fieldIds: Record<string, string> = {};
  for (const table of tables) {
    for (const field of table.fields) fieldIds[`${table.name}.${field.name}`] = field.id;
  }

  const group = (name: string) => makeGroup(admin, name);
  const [analysts, builders, viewers, readers, querying, regionalGroup, ordersOnly] = [
    await group("Analysts"),
    await group("Builders"),
    await group("Viewers"),
    await group("Readers"),
    await group("Querying"),
    await group("Regional"),
    await group("OrdersOnly"),
  ];
  const person = (name: string, groupIds: string[]) =>
    server.addUser(admin, { email: `${name.toLowerCase()}@example.com`, name, groupIds });
  const clients: Record<Person, TestClient> = {
    admin,
    analyst: await person("Analyst", [analysts]),
    builder: await person("Builder", [builders]),
    viewer: await person("Viewer", [viewers]),
    contentOnly: await person("ContentOnly", [readers]),
    dataOnly: await person("DataOnly", [querying]),
    nobody: await person("Nobody", []),
    regional: await person("Regional", [regionalGroup]),
    regionalUnion: await person("RegionalUnion", [regionalGroup]),
    regionalMissing: await person("RegionalMissing", [regionalGroup]),
    regionalLifted: await person("RegionalLifted", [regionalGroup, builders]),
    ordersOnly: await person("OrdersOnly", [ordersOnly]),
  };

  const country = "Sweden";
  const countries: [string, string] = ["Sweden", "India"];
  const customersOf = (names: string[]) =>
    sample
      .prepare(
        `SELECT id FROM customers WHERE country IN (${names.map(() => "?").join(", ")}) ORDER BY id`,
      )
      .all(...names)
      .map((row) => Number((row as { id: number }).id));
  const setAttributes = async (who: Person, attributes: Record<string, unknown>) => {
    const me = await clients[who].me();
    await changePerson(admin, me.user.id, { attributes: attributes as never });
  };
  await setAttributes("regional", { country, customer_ids: customersOf([country]) });
  await setAttributes("regionalUnion", {
    country: countries,
    customer_ids: customersOf(countries),
  });
  await setAttributes("regionalLifted", { country, customer_ids: customersOf([country]) });

  const grant = (
    groupId: string,
    scope: DataGrant["scope"],
    level: DataGrant["level"],
    extra: Partial<DataGrant> = {},
  ): DataGrant => ({ groupId, datasourceId: source.id, scope, level, ...extra });
  const data = await admin.ok(permissionRoutes.data, { params: { id: source.id } });
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: source.id },
    body: {
      revision: data.revision,
      grants: [
        grant(analysts, { kind: "source" }, "query", { native: true }),
        grant(builders, { kind: "source" }, "query"),
        grant(viewers, { kind: "source" }, "view"),
        grant(querying, { kind: "source" }, "query"),
        grant(regionalGroup, { kind: "source" }, "query"),
        // Directly on a column of the table.
        grant(regionalGroup, { kind: "table", tableId: tableId("customers") }, "query", {
          rowPolicy: call("=", [col("country"), attr("country")]),
        }),
        // Through the key to customers: orders of the person's customers.
        grant(regionalGroup, { kind: "table", tableId: tableId("orders") }, "query", {
          rowPolicy: call("=", [col("customer_id"), attr("customer_ids")]),
        }),
        grant(ordersOnly, { kind: "table", tableId: tableId("orders") }, "query"),
      ],
    },
  });

  const shared = (
    await admin.ok(collectionRoutes.create, {
      body: { name: "Shared", parentId: ROOT_COLLECTION_ID },
    })
  ).id;
  const finance = (
    await admin.ok(collectionRoutes.create, {
      body: { name: "Finance", parentId: ROOT_COLLECTION_ID },
    })
  ).id;
  const content = await admin.ok(permissionRoutes.content, {});
  await admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "none" },
        { groupId: analysts, collectionId: ROOT_COLLECTION_ID, level: "edit" },
        ...[builders, viewers, readers, regionalGroup, ordersOnly].map((groupId) => ({
          groupId,
          collectionId: shared,
          level: "view" as const,
        })),
      ],
    },
  });

  const table = (name: string): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: source.id,
    source: { type: "table", schema: null, table: name },
    stages: [{}],
  });
  const native = (text: string, tags: Extract<Query, { type: "native" }>["tags"] = []): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: source.id,
    text,
    tags,
  });
  const save = async (name: string, query: Query, collectionId = shared) =>
    (await admin.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;

  const byStatusQuery: StructuredQuery = {
    ...table("orders"),
    stages: [
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  };
  const byStatus = await save("Orders by status", byStatusQuery);
  const plainOrders = await save("Orders", {
    ...table("orders"),
    stages: [{ fields: [col("id"), col("customer_id"), col("status"), col("total")] }],
  });
  const nativeId = await save(
    "Orders by status in SQL",
    native("SELECT status, count(*) AS orders FROM orders GROUP BY status ORDER BY status"),
  );
  // Running it once stores its columns, which questions built on it read.
  await runResult(admin, runRoutes.question, { params: { id: nativeId }, body: {} });
  const onByStatus = await save("Busy statuses", {
    ...table("orders"),
    source: { type: "question", questionId: byStatus },
    stages: [{ filters: [call(">", [col("count"), lit(1000)])] }],
  });
  const onNative = await save("Statuses from SQL", {
    ...table("orders"),
    source: { type: "question", questionId: nativeId },
    stages: [{ filters: [call(">", [col("orders"), lit(1000)])] }],
  });
  const countByCountry = (expr: ReturnType<typeof col>): StructuredQuery["stages"][number] => ({
    breakouts: [{ name: "country", expr }],
    aggregations: [{ name: "count", expr: call("count", []) }],
  });
  const byCountryVia = await save("Orders by country", {
    ...table("orders"),
    stages: [countByCountry(col("country", { via: ["customer_id"] }))],
  });
  const byCountryJoin = await save("Orders by country, joined", {
    ...table("orders"),
    stages: [
      {
        joins: [
          {
            alias: "c",
            source: { type: "table", schema: null, table: "customers" },
            strategy: "inner",
            on: call("=", [col("customer_id"), col("id", { join: "c" })]),
          },
        ],
        ...countByCountry(col("country", { join: "c" })),
      },
    ],
  });
  const financeId = await save("Revenue", byStatusQuery, finance);

  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Shop overview", collectionId: shared },
  });
  const cardIds: Record<CardName, string> = {
    byStatus: newId(),
    native: newId(),
    finance: newId(),
    byStatusAgain: newId(),
    byCountryVia: newId(),
    recent: newId(),
  };
  const card = (name: CardName, questionId: string, x: number, wiring: unknown[] = []) => ({
    id: cardIds[name],
    tabId: null,
    kind: "question" as const,
    questionId,
    x,
    y: 0,
    w: 4,
    h: 4,
    wiring: wiring as never,
  });
  const statusWire = {
    parameterId: "status",
    target: { type: "column", stage: 0, column: col("status") },
  };
  const createdWire = {
    parameterId: "created",
    target: { type: "column", stage: 0, column: col("created_at") },
  };
  // Through the foreign key to customers.
  const countryWire = {
    parameterId: "country",
    target: { type: "column", stage: 0, column: col("country", { via: ["customer_id"] }) },
  };
  const recentQuestion = await save("Recent orders", {
    ...table("orders"),
    stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
  });
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Shop overview",
      description: null,
      parameters: [
        {
          id: "status",
          name: "Status",
          slug: "status",
          type: "text",
          values: { source: "targets" },
        },
        { id: "created", name: "Created", slug: "created", type: "date-range" },
        {
          id: "country",
          name: "Country",
          slug: "country",
          type: "text",
          values: { source: "targets" },
        },
      ],
      tabs: [],
      cards: [
        card("byStatus", byStatus, 0, [statusWire, createdWire]),
        card("native", nativeId, 4),
        card("finance", financeId, 8, [statusWire]),
        card("byStatusAgain", byStatus, 12, [statusWire, createdWire]),
        card("byCountryVia", byCountryVia, 16, [statusWire, countryWire]),
        card("recent", recentQuestion, 20, [createdWire]),
      ],
    },
  });

  return {
    server,
    sample,
    samplePath: path,
    clients,
    ids: {
      source: source.id,
      shared,
      finance,
      regionalGroup,
      fields: fieldIds,
      questions: {
        byStatus,
        plainOrders,
        native: nativeId,
        onByStatus,
        onNative,
        byCountryVia,
        byCountryJoin,
        finance: financeId,
      },
      dashboard: dashboard.id,
      cards: cardIds,
    },
    country,
    countries,
    table,
    native,
    async stop() {
      sample.close();
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The events of a streaming run as sent, read to its end. */
export async function rawRunEvents<R extends RouteContract>(
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<RunEvent[]> {
  const result = await client.call(route, input);
  if (result.status !== 200 || typeof result.body !== "string") {
    throw new Error(`${route.path} answered ${result.status}: ${JSON.stringify(result.body)}`);
  }
  expect(result.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
  return result.body
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => runEventSchema.parse(JSON.parse(line)));
}

/** The events of a streaming run, read to its end, with results sent in pieces put together. */
export async function runEvents<R extends RouteContract>(
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<RunEvent[]> {
  const assembler = new ResultAssembler();
  const events: RunEvent[] = [];
  for (const event of await rawRunEvents(client, route, input)) {
    const result = assembler.add(event);
    if (event.type === "result-values") continue;
    events.push(event.type === "result" && result ? { ...event, result } : event);
  }
  return events;
}

/** A streaming run's result, or an error naming the error event. */
export async function runResult<R extends RouteContract>(
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<ResultSet> {
  const events = await runEvents(client, route, input);
  const result = events.find((event) => event.type === "result");
  if (result?.type === "result") return result.result;
  throw new Error(`The run failed: ${JSON.stringify(events.filter((e) => e.type === "error"))}`);
}

/** A streaming run's error, failing the test if it succeeded. */
export async function runError<R extends RouteContract>(
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<ErrorBody["error"]> {
  const events = await runEvents(client, route, input);
  const error = events.find((event) => event.type === "error");
  if (error?.type !== "error") throw new Error(`The run succeeded: ${JSON.stringify(events)}`);
  return error.error as ErrorBody["error"];
}

/** A request for a route as the client sends it, for reading a stream by hand. */
export async function rawRequest<R extends RouteContract>(
  server: Pick<TestServer, "app">,
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<Response> {
  const params = input.params as Record<string, string> | undefined;
  return await server.app.request(
    routeUrl(route.path, params),
    {
      method: route.method,
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        ...(client.cookie ? { cookie: client.cookie } : {}),
      },
      body: JSON.stringify(input.body),
    },
    { incoming: { socket: { remoteAddress: "203.0.113.5" } } },
  );
}
