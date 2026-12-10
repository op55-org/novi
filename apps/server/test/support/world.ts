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
  metadataRoutes,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  type StructuredQuery,
} from "@novi/core";
import type { FakeTable } from "./fake-driver.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
  type TestServerOptions,
} from "./server.ts";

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

export async function buildWorld(options: TestServerOptions = {}): Promise<World> {
  const server = await createTestServer(options);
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
    },
  });
  await server.services.jobs.runDue();
  const { tables } = await admin.ok(metadataRoutes.tables, { params: { id: source.id } });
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
