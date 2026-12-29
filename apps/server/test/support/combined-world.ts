import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { type Driver, duckdbCombiner, duckdbDriver, sqliteDriver } from "@novi/connectors";
import {
  attr,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  type ResultSet,
  ROOT_COLLECTION_ID,
  type StructuredQuery,
} from "@novi/core";
import { duckdb, sqlite } from "@novi/sql";
import type { RunLimits } from "../../src/pipeline/limits.ts";
import type { Holds } from "./holds.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
} from "./server.ts";
import { tablesWithFields } from "./tables.ts";

/**
 * An organization over three data sources, for questions that combine
 * them, each read by its engine's real driver:
 *
 * | Source | Engine | Zone | Tables |
 * | --- | --- | --- | --- |
 * | Shop | SQLite | UTC | `customers`, `orders` |
 * | Shop copy | SQLite | UTC | the same tables, a copy of Shop's file |
 * | Ledger | DuckDB | America/New_York | `accounts`, typed at the edges of what is kept exactly; `notes` |
 * | Ledger copy | DuckDB | Europe/Paris | the same tables, a copy of Ledger's file |
 *
 * | Person | Data |
 * | --- | --- |
 * | admin | everything |
 * | analyst | `query` and SQL on every source |
 * | builder | `query` on every source |
 * | viewer | `view` on every source |
 * | shopOnly | `query` on Shop and Shop copy, nothing of Ledger |
 * | notAccounts | `query` on Shop and Shop copy, and on Ledger's `notes` alone |
 * | regional | `query` on every source, but orders only of their `customer_ids` on Shop |
 *
 * Every person but admin may see the Shared collection.
 */
export interface CombinedWorld {
  /** Shop's file, for changing a view between runs. */
  shopPath: string;
  server: TestServer;
  clients: Record<CombinedPerson, TestClient>;
  /** The group of each person but admin, by the person. */
  groups: Record<Exclude<CombinedPerson, "admin">, string>;
  ids: { shop: string; copy: string; ledger: string; ledgerCopy: string; shared: string };
  /** A question of no stages on one of the sources' tables. */
  table(source: SourceName, name: string): StructuredQuery;
  /** A join source of a table of another data source. */
  joined(
    source: SourceName,
    name: string,
  ): {
    type: "table";
    datasourceId: string;
    schema: string | null;
    table: string;
  };
  stop(): Promise<void>;
}

export type SourceName = "shop" | "copy" | "ledger" | "ledgerCopy";

export type CombinedPerson =
  | "admin"
  | "analyst"
  | "builder"
  | "viewer"
  | "shopOnly"
  | "notAccounts"
  | "regional";

/** The customers each regional person sees the orders of. */
export const REGIONAL_CUSTOMERS = [1, 2];

const SHOP = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, country TEXT);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers (id),
  status TEXT NOT NULL,
  total DECIMAL(10, 2) NOT NULL,
  created_at DATETIME NOT NULL
);
INSERT INTO customers VALUES
  (1, 'Ada', 'Sweden'), (2, 'Bo', 'India'), (3, 'Cy', 'Sweden'),
  (4, ' dee ', 'India'), (5, 'ADA', 'Chile'), (6, NULL, 'Chile');
INSERT INTO orders VALUES
  (1, 1, 'paid', 10.5, '2024-01-05 10:00:00'),
  (2, 1, 'paid', 20.25, '2024-02-01 00:00:00'),
  (3, 2, 'open', 5, '2024-02-10 12:30:00'),
  (4, 3, 'paid', 7.75, '2024-03-01 08:00:00'),
  (5, NULL, 'paid', 1, '2024-03-02 09:00:00'),
  (6, 4, 'void', 2.5, '2024-03-03 10:00:00'),
  (7, 7, 'paid', 3, '2024-03-04 11:00:00');
`;

const LEDGER = `
CREATE TABLE accounts (
  customer_id BIGINT,
  tier VARCHAR,
  credit DECIMAL(38, 10),
  big HUGEINT,
  opened TIMESTAMP,
  checked TIMESTAMPTZ
);
INSERT INTO accounts VALUES
  (1, 'gold', 1234567890123456789012345678.0123456789, 170141183460469231731687303715884105727,
    '2024-01-02 03:04:05.123456', '2024-01-02 03:04:05.123456+00'),
  (2, 'Gold', -0.0000000001, -170141183460469231731687303715884105727,
    '2024-02-29 23:59:59.999999', NULL),
  (3, '', NULL, 9007199254740993, NULL, NULL),
  (3, ' gold ', 0, 0, '2024-03-01 00:00:00', '2024-03-01 00:00:00+00'),
  (99, 'orphan', 1, 1, NULL, NULL);
CREATE TABLE notes (customer_id BIGINT, note VARCHAR);
INSERT INTO notes VALUES (1, 'first'), (2, 'second');
`;

/** How a combined world is built. */
export interface CombinedWorldOptions {
  runLimits?: Partial<RunLimits>;
  /** How long its sources' results are kept; not at all unless it is said. */
  cacheTtlSeconds?: number;
  /** Where its engines' statements, loads, and combining steps can be held. */
  holds?: Holds;
  /** Rows of `numbers (id, customer_id, label)` in Shop and Shop copy: labels of 80 digits. */
  numbers?: number;
  /** Statements run in Shop after its tables are made, so Shop copy has their tables too. */
  shopSql?: string;
  /** Additional tables for a run on Ledger and its copy. */
  ledgerSql?: string;
  /** The driver of Ledger and its copy, in place of DuckDB's as it is. */
  duckdb?: Driver;
}

export async function buildCombinedWorld(
  options: CombinedWorldOptions = {},
): Promise<CombinedWorld> {
  const dir = mkdtempSync(join(tmpdir(), "novi-combined-"));
  try {
    return await buildIn(dir, options);
  } catch (error) {
    // A world that could not be built leaves nothing behind.
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

async function buildIn(dir: string, options: CombinedWorldOptions): Promise<CombinedWorld> {
  const shopPath = join(dir, "shop.sqlite");
  // An order of a customer that does not exist, for joins that find no match.
  const shop = new DatabaseSync(shopPath, { enableForeignKeyConstraints: false });
  shop.exec(SHOP);
  if (options.numbers !== undefined) {
    shop.exec(`CREATE TABLE numbers (id INTEGER, customer_id INTEGER, label TEXT); INSERT INTO numbers
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${options.numbers})
      SELECT i AS id, i % 7 + 1 AS customer_id, printf('%080d', i) AS label FROM n`);
  }
  if (options.shopSql !== undefined) shop.exec(options.shopSql);
  shop.close();
  const copyPath = join(dir, "copy.sqlite");
  copyFileSync(shopPath, copyPath);
  const ledgerPath = join(dir, "ledger.duckdb");
  const instance = await DuckDBInstance.create(ledgerPath);
  const connection = await instance.connect();
  await connection.run(LEDGER);
  if (options.ledgerSql) await connection.run(options.ledgerSql);
  connection.closeSync();
  instance.closeSync();
  const ledgerCopyPath = join(dir, "ledger-copy.duckdb");
  copyFileSync(ledgerPath, ledgerCopyPath);

  const holds = options.holds;
  const ledgers = options.duckdb ?? duckdbDriver();
  const server = await createTestServer({
    engines: [
      { driver: holds ? holds.driver(sqliteDriver()) : sqliteDriver(), dialect: sqlite },
      {
        driver: holds ? holds.driver(ledgers) : ledgers,
        dialect: duckdb,
        combines: holds ? holds.combiner(duckdbCombiner()) : duckdbCombiner(),
      },
    ],
    ...(options.runLimits ? { runLimits: options.runLimits } : {}),
  });
  const admin = await server.setupAdmin();
  const create = async (name: string, engine: string, path: string, timeZone: string | null) =>
    (
      await admin.ok(datasourceRoutes.create, {
        body: {
          name,
          engine,
          settings: { path },
          timeZone,
          access: "none",
          cacheTtlSeconds: options.cacheTtlSeconds ?? null,
        },
      })
    ).id;
  const ids = {
    shop: await create("Shop", "sqlite", shopPath, null),
    copy: await create("Shop copy", "sqlite", copyPath, null),
    ledger: await create("Ledger", "duckdb", ledgerPath, "America/New_York"),
    ledgerCopy: await create("Ledger copy", "duckdb", ledgerCopyPath, "Europe/Paris"),
    shared: "",
  };
  await server.services.jobs.runDue();

  const group = (name: string) => makeGroup(admin, name);
  const groups = {
    analysts: await group("Analysts"),
    builders: await group("Builders"),
    viewers: await group("Viewers"),
    shopOnly: await group("ShopOnly"),
    notAccounts: await group("NotAccounts"),
    regional: await group("Regional"),
  };
  const person = (name: string, groupIds: string[]) =>
    server.addUser(admin, { email: `${name.toLowerCase()}@example.com`, name, groupIds });
  const clients: Record<CombinedPerson, TestClient> = {
    admin,
    analyst: await person("Analyst", [groups.analysts]),
    builder: await person("Builder", [groups.builders]),
    viewer: await person("Viewer", [groups.viewers]),
    shopOnly: await person("ShopOnly", [groups.shopOnly]),
    notAccounts: await person("NotAccounts", [groups.notAccounts]),
    regional: await person("Regional", [groups.regional]),
  };
  const regional = await clients.regional.me();
  await changePerson(admin, regional.user.id, { attributes: { customer_ids: REGIONAL_CUSTOMERS } });

  const tableIds = async (source: string) => {
    const tables = await tablesWithFields(admin, source);
    return (name: string) => {
      const found = tables.find((table) => table.name === name);
      if (!found) throw new Error(`No table ${name}.`);
      return found.id;
    };
  };
  const shopTable = await tableIds(ids.shop);
  const ledgerTable = await tableIds(ids.ledger);
  const grantsOn = async (datasourceId: string, grants: Omit<DataGrant, "datasourceId">[]) => {
    const current = await admin.ok(permissionRoutes.data, { params: { id: datasourceId } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: datasourceId },
      body: {
        revision: current.revision,
        grants: grants.map((grant) => ({ ...grant, datasourceId })),
      },
    });
  };
  const everywhere = (datasourceId: string): Omit<DataGrant, "datasourceId">[] => [
    { groupId: groups.analysts, scope: { kind: "source" }, level: "query", native: true },
    { groupId: groups.builders, scope: { kind: "source" }, level: "query" },
    { groupId: groups.viewers, scope: { kind: "source" }, level: "view" },
    ...(datasourceId === ids.ledger || datasourceId === ids.ledgerCopy
      ? []
      : [
          { groupId: groups.shopOnly, scope: { kind: "source" }, level: "query" } as const,
          { groupId: groups.notAccounts, scope: { kind: "source" }, level: "query" } as const,
        ]),
  ];
  await grantsOn(ids.shop, [
    ...everywhere(ids.shop),
    { groupId: groups.regional, scope: { kind: "source" }, level: "query" },
    {
      groupId: groups.regional,
      scope: { kind: "table", tableId: shopTable("orders") },
      level: "query",
      rowPolicy: call("=", [col("customer_id"), attr("customer_ids")]),
    },
  ]);
  await grantsOn(ids.copy, [
    ...everywhere(ids.copy),
    { groupId: groups.regional, scope: { kind: "source" }, level: "query" },
  ]);
  await grantsOn(ids.ledger, [
    ...everywhere(ids.ledger),
    {
      groupId: groups.notAccounts,
      scope: { kind: "table", tableId: ledgerTable("notes") },
      level: "query",
    },
    { groupId: groups.regional, scope: { kind: "source" }, level: "query" },
  ]);
  await grantsOn(ids.ledgerCopy, [
    ...everywhere(ids.ledgerCopy),
    { groupId: groups.regional, scope: { kind: "source" }, level: "query" },
  ]);

  ids.shared = (
    await admin.ok(collectionRoutes.create, {
      body: { name: "Shared", parentId: ROOT_COLLECTION_ID },
    })
  ).id;
  const content = await admin.ok(permissionRoutes.content, {});
  await admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "none" },
        { groupId: groups.analysts, collectionId: ROOT_COLLECTION_ID, level: "edit" },
        ...Object.values(groups).map((groupId) => ({
          groupId,
          collectionId: ids.shared,
          level: "view" as const,
        })),
      ],
    },
  });

  const sourceId = (source: SourceName) => ids[source];
  const schemaOf = (source: SourceName) =>
    source === "ledger" || source === "ledgerCopy" ? "main" : null;
  return {
    server,
    shopPath,
    clients,
    groups: {
      analyst: groups.analysts,
      builder: groups.builders,
      viewer: groups.viewers,
      shopOnly: groups.shopOnly,
      notAccounts: groups.notAccounts,
      regional: groups.regional,
    },
    ids,
    table: (source, name) => ({
      type: "structured",
      version: 1,
      datasourceId: sourceId(source),
      source: { type: "table", schema: schemaOf(source), table: name },
      stages: [{}],
    }),
    joined: (source, name) => ({
      type: "table",
      datasourceId: sourceId(source),
      schema: schemaOf(source),
      table: name,
    }),
    async stop() {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A result's rows, each value as its column's encoding holds it, text of a dictionary looked up. */
export function rowsOf(result: ResultSet): unknown[][] {
  const columns = result.data.map((data) =>
    Array.isArray(data)
      ? data
      : data.codes.map((code) => (code < 0 ? null : data.dictionary[code])),
  );
  return Array.from({ length: result.rowCount }, (_, row) =>
    columns.map((values) => values[row] ?? null),
  );
}
