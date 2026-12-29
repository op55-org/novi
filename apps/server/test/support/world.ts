import { PGlite } from "@electric-sql/pglite";
import type { BaseType } from "@novi/core";
import {
  attr,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  lit,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  type StructuredQuery,
} from "@novi/core";
import type { FakeAnswer, FakeTable } from "./fake-driver.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
  type TestServerOptions,
} from "./server.ts";
import { listedTables } from "./tables.ts";

/**
 * A small organization for access and content tests, built through the API:
 *
 * | Person | Groups | Attributes |
 * | --- | --- | --- |
 * | admin | Administrators | |
 * | analyst | Analysts | |
 * | seller | Sales | region = EMEA |
 * | viewer | (Everyone only) | |
 *
 * The data source Shop has `public.orders`, `public.customers`, and
 * `hr.salaries`. Data grants: Everyone `view` on the source but `none` on
 * the `hr` schema; Analysts `query` with native SQL; Sales `query` on
 * `orders` with a row policy on region.
 *
 * Collections under the root (Everyone `view`, Analysts `edit`): Shared
 * (inherits), Finance (Everyone `none`, Analysts `view`), and Sales team
 * (Everyone `none`, Sales `edit`).
 *
 * The fake engine runs no statement unless the world is built with `rows`:
 * then the tables hold `ROWS` in an embedded PostgreSQL (PGlite), and every
 * statement runs there, windows of a table included.
 */
export interface World {
  server: TestServer;
  admin: TestClient;
  analyst: TestClient;
  seller: TestClient;
  viewer: TestClient;
  ids: {
    analyst: string;
    seller: string;
    viewer: string;
    analysts: string;
    sales: string;
    source: string;
    orders: string;
    customers: string;
    salaries: string;
    shared: string;
    finance: string;
    salesTeam: string;
    viewerPersonal: string;
    /** On orders, in Shared. */
    ordersQuestion: string;
    /** On hr.salaries, in Shared. */
    salariesQuestion: string;
    /** Native SQL, in Shared. */
    nativeQuestion: string;
    /** On orders following customer_id to customers, in Shared. */
    viaQuestion: string;
    /** On orders, in Finance. */
    financeQuestion: string;
    /** In Shared, with cards for the orders, salaries, and native questions and a text card. */
    dashboard: string;
  };
  orders(): StructuredQuery;
  table(name: "orders" | "customers" | "salaries"): StructuredQuery;
  native(sql?: string): Query;
}

const TABLES: FakeTable[] = [
  {
    schema: "public",
    name: "orders",
    columns: [
      { name: "id", baseType: "integer", primaryKey: true },
      { name: "customer_id", baseType: "integer" },
      { name: "region", baseType: "string" },
      { name: "total", baseType: "decimal" },
    ],
    foreignKeys: [
      {
        column: "customer_id",
        references: { schema: "public", table: "customers", column: "id" },
        enforced: true,
      },
    ],
  },
  {
    schema: "public",
    name: "customers",
    columns: [
      { name: "id", baseType: "integer", primaryKey: true },
      { name: "name", baseType: "string" },
    ],
  },
  {
    schema: "hr",
    name: "salaries",
    columns: [
      { name: "id", baseType: "integer", primaryKey: true },
      { name: "amount", baseType: "decimal" },
    ],
  },
];

/** The rows the tables hold in a world built with `rows`, in PostgreSQL. */
const ROWS = `
  create schema hr;
  create table public.customers (id integer primary key, name text);
  create table public.orders (
    id integer primary key,
    customer_id integer references public.customers (id),
    region text,
    total numeric
  );
  create table hr.salaries (id integer primary key, amount numeric);
  insert into public.customers values (1, 'Ada'), (2, 'Bo');
  insert into public.orders values
    (1, 1, 'EMEA', 120.50), (2, 2, 'APAC', 80), (3, 1, 'EMEA', 15.25), (4, 2, 'AMER', 300);
  insert into hr.salaries values (1, 52000), (2, 61000), (3, 74500.50);
`;

/** PostgreSQL's types a statement over `ROWS` answers, by OID: their names and base types. */
const TYPES: Record<number, { name: string; baseType: BaseType }> = {
  16: { name: "bool", baseType: "boolean" },
  20: { name: "int8", baseType: "integer" },
  21: { name: "int2", baseType: "integer" },
  23: { name: "int4", baseType: "integer" },
  25: { name: "text", baseType: "string" },
  701: { name: "float8", baseType: "float" },
  1043: { name: "varchar", baseType: "string" },
  1700: { name: "numeric", baseType: "decimal" },
};

/**
 * Values as the PostgreSQL driver hands them over (`DriverValue`): booleans,
 * small integers, and doubles as JavaScript values, the rest as PostgreSQL's
 * text, so a statement's answer here is the answer the driver would give.
 */
const PARSERS = {
  16: (value: string) => value === "t",
  20: (value: string) => value,
  21: Number,
  23: Number,
  701: Number,
  1700: (value: string) => value,
};

/** A value of `PARSERS`' making, as a driver hands it over. */
function driverValue(value: unknown): FakeAnswer["rows"][number][number] {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
    return value as string | number | boolean | null;
  }
  throw new Error(`The world's engine answered a value it cannot hand over: ${String(value)}.`);
}

/** Runs statements over `ROWS` in PGlite, as `FakeState.runs`; `close` ends it. */
async function rowsEngine(): Promise<{
  runs: (text: string, params: readonly unknown[]) => Promise<FakeAnswer>;
  close: () => Promise<void>;
}> {
  const database = await PGlite.create();
  await database.exec(ROWS);
  return {
    async runs(text, params) {
      const answer = await database.query<unknown[]>(text, [...params], {
        rowMode: "array",
        parsers: PARSERS,
      });
      return {
        columns: answer.fields.map((field) => {
          const type = TYPES[field.dataTypeID];
          if (type === undefined) {
            throw new Error(`The world's engine answers no column of type ${field.dataTypeID}.`);
          }
          return { name: field.name, databaseType: type.name, baseType: type.baseType };
        }),
        rows: answer.rows.map((row) => row.map(driverValue)),
      };
    },
    close: () => database.close(),
  };
}

/** How a world is built: its server's options, and whether its tables hold `ROWS`. */
export interface WorldOptions extends TestServerOptions {
  /** Whether the fake engine runs statements over `ROWS` in PGlite; it runs none when absent. */
  rows?: boolean;
}

export async function buildWorld(options: WorldOptions = {}): Promise<World> {
  const { rows = false, ...serverOptions } = options;
  const server = await createTestServer(serverOptions);
  if (rows) {
    const engine = await rowsEngine();
    server.fake.runs = engine.runs;
    const stop = server.stop;
    server.stop = async () => {
      await stop();
      await engine.close();
    };
  }
  const admin = await server.setupAdmin();
  const analysts = await makeGroup(admin, "Analysts");
  const sales = await makeGroup(admin, "Sales");
  const analyst = await server.addUser(admin, {
    email: "analyst@example.com",
    name: "Ana Analyst",
    groupIds: [analysts],
  });
  const seller = await server.addUser(admin, {
    email: "seller@example.com",
    name: "Sam Seller",
    groupIds: [sales],
  });
  const viewer = await server.addUser(admin, { email: "viewer@example.com", name: "Vic Viewer" });
  const sellerId = (await seller.me()).user.id;
  await changePerson(admin, sellerId, { attributes: { region: "EMEA" } });
  const viewerMe = await viewer.me();

  server.fake.tables = TABLES;
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Shop",
      engine: "fake",
      settings: { host: "shop", database: "shop", password: "right" },
      access: "view",
      // Off: what a test asks reaches the engine. One about the cache sets a lifetime.
      cacheTtlSeconds: null,
    },
  });
  await server.services.jobs.runDue();
  const tables = await listedTables(admin, source.id);
  const tableId = (name: string) => tables.find((table) => table.name === name)!.id;

  const grant = (
    groupId: string,
    scope: DataGrant["scope"],
    level: DataGrant["level"],
    extra: Partial<DataGrant> = {},
  ): DataGrant => ({
    groupId,
    datasourceId: source.id,
    scope,
    level,
    ...extra,
  });
  const data = await admin.ok(permissionRoutes.data, { params: { id: source.id } });
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: source.id },
    body: {
      revision: data.revision,
      grants: [
        grant(EVERYONE_GROUP_ID, { kind: "source" }, "view"),
        grant(EVERYONE_GROUP_ID, { kind: "schema", schema: "hr" }, "none"),
        grant(analysts, { kind: "source" }, "query", { native: true }),
        grant(sales, { kind: "table", tableId: tableId("orders") }, "query", {
          rowPolicy: call("=", [col("region"), attr("region")]),
        }),
      ],
    },
  });

  const collection = async (name: string) =>
    (await admin.ok(collectionRoutes.create, { body: { name, parentId: ROOT_COLLECTION_ID } })).id;
  const shared = await collection("Shared");
  const finance = await collection("Finance");
  const salesTeam = await collection("Sales team");
  const content = await admin.ok(permissionRoutes.content, {});
  await admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
        { groupId: analysts, collectionId: ROOT_COLLECTION_ID, level: "edit" },
        { groupId: EVERYONE_GROUP_ID, collectionId: finance, level: "none" },
        { groupId: analysts, collectionId: finance, level: "view" },
        { groupId: EVERYONE_GROUP_ID, collectionId: salesTeam, level: "none" },
        { groupId: sales, collectionId: salesTeam, level: "edit" },
      ],
    },
  });

  const table = (name: "orders" | "customers" | "salaries"): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: source.id,
    source: { type: "table", schema: name === "salaries" ? "hr" : "public", table: name },
    stages: [{}],
  });
  const native = (sql = "select 1"): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: source.id,
    text: sql,
    tags: [],
  });
  const question = async (name: string, collectionId: string, query: Query) =>
    (await admin.ok(questionRoutes.create, { body: { name, collectionId, query } })).id;

  const ordersQuestion = await question("Orders by region", shared, table("orders"));
  const salariesQuestion = await question("Salaries", shared, table("salaries"));
  const nativeQuestion = await question("Raw SQL", shared, native());
  const viaQuestion = await question("Orders by customer", shared, {
    ...table("orders"),
    stages: [
      { breakouts: [{ name: "customer_name", expr: col("name", { via: ["customer_id"] }) }] },
    ],
  });
  const financeQuestion = await question("Revenue", finance, {
    ...table("orders"),
    stages: [{ filters: [call(">", [col("total"), lit(0)])] }],
  });

  const dashboard = await admin.ok(dashboardRoutes.create, {
    body: { name: "Overview", collectionId: shared },
  });
  /** A question card wired to one filter by a column of its first step, or to none. */
  const card = (questionId: string, x: number, wire?: { parameterId: string; column: string }) => ({
    id: newId(),
    tabId: null,
    kind: "question" as const,
    questionId,
    x,
    y: 0,
    w: 6,
    h: 4,
    overrides: { title: `Card for ${questionId.slice(-4)}` },
    wiring: wire
      ? [
          {
            parameterId: wire.parameterId,
            target: { type: "column" as const, stage: 0, column: col(wire.column) },
          },
        ]
      : [],
  });
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboard.id },
    body: {
      revision: dashboard.revision,
      name: "Overview",
      description: null,
      parameters: [
        { id: "region", name: "Region", slug: "region", type: "text" },
        { id: "amount", name: "Amount", slug: "amount", type: "number" },
      ],
      tabs: [],
      cards: [
        card(ordersQuestion, 0, { parameterId: "region", column: "region" }),
        card(salariesQuestion, 6, { parameterId: "amount", column: "amount" }),
        card(nativeQuestion, 12),
        { id: newId(), tabId: null, kind: "text", text: "# Notes", x: 18, y: 0, w: 6, h: 2 },
      ],
    },
  });

  return {
    server,
    admin,
    analyst,
    seller,
    viewer,
    ids: {
      analyst: (await analyst.me()).user.id,
      seller: sellerId,
      viewer: viewerMe.user.id,
      analysts,
      sales,
      source: source.id,
      orders: tableId("orders"),
      customers: tableId("customers"),
      salaries: tableId("salaries"),
      shared,
      finance,
      salesTeam,
      viewerPersonal: viewerMe.user.personalCollectionId,
      ordersQuestion,
      salariesQuestion,
      nativeQuestion,
      viaQuestion,
      financeQuestion,
      dashboard: dashboard.id,
    },
    orders: () => table("orders"),
    table,
    native,
  };
}
