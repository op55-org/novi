import { expect, inject } from "vitest";
import { type IntrospectedTable, influxdbDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine, Lacking } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * InfluxDB's part in the drivers' tests: an InfluxDB 3 Core started for
 * the run from NOVI_TEST_INFLUXDB (`scripts/influxdb-test-server.mjs`),
 * whose own zone is New York so that nothing may depend on it; a database
 * of its own for each part of the tests.
 */

declare module "vitest" {
  export interface ProvidedContext {
    influxdb: { url: string | null; token: string | null; reason: string | null };
  }
}

/** The InfluxDB server of the run, or why there is none. */
export const server = inject("influxdb");

/** Sends a request to the server as its administrator, apart from the driver. */
export async function admin(method: string, path: string, body?: unknown): Promise<string> {
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${server.token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const output = await response.text();
  if (!response.ok) throw new Error(output);
  return output;
}

/** Writes line protocol to `database`, times in nanoseconds. */
export const write = (database: string, lines: string[]) =>
  admin("POST", `/api/v3/write_lp?db=${database}&precision=nanosecond`, lines.join("\n"));

/** A table with tags and typed fields, made before any row is written. */
export const table = (database: string, name: string, tags: string[], fields: [string, string][]) =>
  admin("POST", "/api/v3/configure/table", {
    db: database,
    table: name,
    tags,
    fields: fields.map(([field, type]) => ({ name: field, type })),
  });

/**
 * A database of its own for one part of the tests, with the fixture in
 * InfluxDB's shape: every table has a `time`; `orders` has a tag; there are
 * no views, keys, or decimals. `gone` is made and deleted, so it is listed
 * by the server under its deleted name (`gone-` and the time), and
 * `metrics-20261210T044821` is a table its writer named so.
 */
export async function fixture(name: string): Promise<{ database: string; drop(): Promise<void> }> {
  const database = `novi_${name}_${process.pid}`;
  await admin("POST", "/api/v3/configure/database", { db: database });
  await table(
    database,
    "customers",
    [],
    [
      ["id", "int64"],
      ["name", "utf8"],
    ],
  );
  await table(
    database,
    "orders",
    ["region"],
    [
      ["id", "int64"],
      ["customer_id", "int64"],
      ["total", "float64"],
    ],
  );
  await write(database, [
    `customers id=1i,name="Ann Okafor" 1`,
    `customers id=2i,name="Bo Lindqvist" 2`,
    `customers id=3i,name="O'Brien; DROP TABLE customers" 3`,
    "orders,region=north id=1i,customer_id=1i,total=25.5 1704189600000000000",
    "orders,region=north id=2i,customer_id=1i,total=150 1706958000000000000",
    "orders,region=south id=3i,customer_id=2i,total=300.25 1709553600000000000",
    // A third table, so a listing has a middle to go on from.
    "readings,host=alpha usage=21.5 1709553600000000000",
    "gone v=1i 1",
    "metrics-20261210T044821 v=2i 2",
  ]);
  await admin("DELETE", `/api/v3/configure/table?db=${database}&table=gone`);
  return {
    database,
    async drop() {
      await admin("DELETE", `/api/v3/configure/database?db=${database}&hard_delete_at=now`).catch(
        () => undefined,
      );
    },
  };
}

/** The server's port. */
export const port = (): number => Number(new URL(server.url ?? "http://127.0.0.1:1").port);

/** Settings that reach `database`, with `extra` over them. */
export const settings = (database: string, extra: Record<string, unknown> = {}) => ({
  host: "127.0.0.1",
  port: port(),
  database,
  token: server.token,
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

/** The type each kind of parameter is cast to, as the dialect binds it. */
const CASTS: Record<string, string> = {
  text: "VARCHAR",
  integer: "BIGINT",
  number: "DOUBLE",
  boolean: "BOOLEAN",
};

/**
 * `types_demo` as InfluxDB's SQL makes it: its tables hold no dates,
 * decimals, binary values, or JSON, but its statements do. Each value is
 * missing in the second row, in its own type.
 */
const TYPES_DEMO = `SELECT id,
  CASE WHEN id = 1 THEN CAST(42 AS INT) END AS small_int,
  CASE WHEN id = 1 THEN CAST(9007199254740993 AS BIGINT) END AS big_int,
  CASE WHEN id = 1 THEN CAST(1.25 AS DOUBLE) END AS ratio,
  CASE WHEN id = 1 THEN CAST('12345.67' AS DECIMAL(12, 2)) END AS amount,
  CASE WHEN id = 1 THEN CAST('12345678901234567890.123' AS DECIMAL(38, 6)) END AS wide,
  CASE WHEN id = 1 THEN true END AS flag,
  CASE WHEN id = 1 THEN DATE '2024-03-10' END AS day,
  CASE WHEN id = 1 THEN CAST('2024-03-10 12:30:00' AS TIMESTAMP) END AS local_ts,
  CASE WHEN id = 1 THEN arrow_cast(CAST('2024-03-10 12:30:00' AS TIMESTAMP), 'Timestamp(ns, "UTC")') END AS instant,
  CASE WHEN id = 1 THEN CAST('13:45:30' AS TIME) END AS clock,
  CASE WHEN id = 1 THEN CAST('ab' AS BYTEA) END AS bytes,
  CASE WHEN id = 1 THEN named_struct('a', 1) END AS doc,
  CASE WHEN id = 1 THEN 'héllo' END AS label
FROM (VALUES (1), (2)) AS t(id)
ORDER BY id`;

/** What a listing of the fixture must say in InfluxDB's terms. */
function listing(tables: readonly IntrospectedTable[]): void {
  const byName = new Map(tables.map((each) => [each.name, each]));
  // What the server's catalog says is deleted is left out, whatever the names.
  expect([...byName.keys()].sort()).toEqual([
    "customers",
    "metrics-20261210T044821",
    "orders",
    "readings",
  ]);
  const customers = byName.get("customers");
  expect(customers).toMatchObject({ schema: null, kind: "table", description: null });
  expect(customers?.columns.map((column) => [column.name, column.baseType])).toEqual([
    ["id", "integer"],
    ["name", "string"],
    ["time", "datetime"],
  ]);
  // A field may be missing in any row; the time never is.
  expect(customers?.columns.map((column) => column.nullable)).toEqual([true, true, false]);
  expect(customers?.columns[2]).toMatchObject({
    databaseType: "Timestamp(ns)",
    temporalStorage: "instant",
    primaryKey: false,
    declaredPrimaryKey: false,
  });
  expect(customers).toMatchObject({ partitionKey: ["time"], sortKey: ["time"], mainTime: "time" });
  const orders = byName.get("orders");
  const region = orders?.columns.find((column) => column.name === "region");
  // A tag: text, which its files are sorted by before time.
  expect(region).toMatchObject({ baseType: "string", databaseType: "Dictionary(Int32, Utf8)" });
  expect(orders).toMatchObject({
    partitionKey: ["time"],
    sortKey: ["region", "time"],
    mainTime: "time",
  });
  expect(orders?.columns.find((column) => column.name === "total")?.baseType).toBe("float");
  // Rows still in the write buffer are not counted, and the server is never asked to count them.
  expect(orders?.rowEstimate === null || typeof orders?.rowEstimate === "number").toBe(true);
}

export const INFLUXDB: ConformanceDescriptor = {
  id: "influxdb",
  instances: [{ name: "InfluxDB", start }],
};

/** The fixture in a database of its own. */
async function start(): Promise<Engine | Lacking> {
  if (server.url === null || server.token === null) {
    return { lacking: server.reason ?? "No InfluxDB server." };
  }
  const { database, drop } = await fixture("conformance");
  return {
    driver: influxdbDriver(),
    config: settings(database),
    context: contextFor("influxdb"),
    param: (n, kind) => `CAST($${n} AS ${CASTS[kind] ?? "VARCHAR"})`,
    // Adds numbers up for many seconds, and returns one row at the end.
    slowQuery: "SELECT sum(value) AS s FROM generate_series(1, 5000000000)",
    manyRows: (count) =>
      `SELECT value AS x, 'row ' || CAST(value AS VARCHAR) AS label FROM generate_series(1, ${count}) ORDER BY value`,
    wideRows: (count, width) =>
      `SELECT value AS x, repeat('x', ${width}) AS label FROM generate_series(1, ${count}) ORDER BY value`,
    unevenRows: (count, most) =>
      `SELECT value AS x, repeat('x', CAST((value * 7919) % ${most} AS INT)) AS label FROM generate_series(1, ${count}) ORDER BY value`,
    // Eight bytes to InfluxDB (a 64-bit number), a few to Novi.
    denseRows: (count) => `SELECT CAST(value % 2 AS BIGINT) AS x FROM generate_series(1, ${count})`,
    schema: null,
    comments: { lacking: "InfluxDB keeps no comments on tables or columns" },
    wideDecimals: true,
    timeBounds: [
      ["SELECT DATE '0001-01-01' AS edge", Date.parse("0001-01-01")],
      ["SELECT DATE '9999-12-31' AS edge", Date.parse("9999-12-31")],
      ["SELECT arrow_cast(-9223372036854775807, 'Timestamp(ns)') AS edge", -9223372036855],
      ["SELECT arrow_cast(9223372036854775807, 'Timestamp(ns)') AS edge", 9223372036854],
      ["SELECT CAST('00:00:00' AS TIME) AS edge", "00:00:00"],
      ["SELECT CAST('23:59:59.999999999' AS TIME) AS edge", "23:59:59.999999999"],
    ],
    createdAt: "instant",
    typesDemo: TYPES_DEMO,
    listing,
    stopWithinMs: 3000,
    rowPastRoom: "engine",
    confirmsStops: {
      lacking:
        "InfluxDB cannot say whether a statement stopped: its stops are held to the run's own time limit, which the suite does not wait for",
    },
    running: { lacking: "InfluxDB says nothing of the statements it runs" },
    engineLimit: { lacking: "InfluxDB has no time limit for a statement" },
    failsAfterReading: { lacking: "InfluxDB does not say what a statement read" },
    failures: [
      {
        name: "a port nothing listens on",
        config: settings(database, { port: 1 }),
        code: "datasource-unavailable",
        message: /127\.0\.0\.1:1\b/,
      },
      {
        name: "a cloud metadata address",
        config: settings(database, { host: "169.254.169.254" }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(database),
        context: contextFor("influxdb", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong token",
        config: settings(database, { token: "apiv3_not-the-token" }),
        code: "datasource-unavailable",
        message: /refused the token/,
      },
      {
        name: "encryption a server does not offer",
        config: settings(database, { tls: "require" }),
        code: "datasource-unavailable",
        message: /TLS|closed/,
      },
      {
        name: "a database that is not there",
        config: settings("nowhere"),
        code: "datasource-unavailable",
        message: /no database named "nowhere"/,
      },
      {
        name: "no host",
        config: settings(database, { host: "" }),
        code: "invalid-request",
        message: /host/,
      },
      {
        name: "no token",
        config: settings(database, { token: undefined }),
        code: "invalid-request",
        message: /token/,
      },
    ],
    stop: drop,
  };
}
