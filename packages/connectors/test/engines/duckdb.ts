import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll } from "vitest";
import { duckdbDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * DuckDB's part in the drivers' tests: a database file made with the
 * conformance fixture, and data files of each kind, in a folder of the
 * test's own, beside files that are not data and a folder outside the
 * roots.
 */

const FIXTURE = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL);
COMMENT ON TABLE customers IS 'People who buy';
COMMENT ON COLUMN customers.name IS 'Full name';
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers (id),
  total DECIMAL(12, 2),
  created_at TIMESTAMP
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE TABLE branches (region INTEGER NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (region, number));
CREATE TABLE visits (
  id INTEGER PRIMARY KEY, region INTEGER, branch INTEGER,
  FOREIGN KEY (region, branch) REFERENCES branches (region, number)
);
CREATE TABLE types_demo (
  id INTEGER PRIMARY KEY, small_int INTEGER, big_int BIGINT, ratio DOUBLE, amount DECIMAL(12, 2),
  wide DECIMAL(38, 6), flag BOOLEAN, day DATE, local_ts TIMESTAMP, instant TIMESTAMPTZ, clock TIME,
  doc VARCHAR, bytes BLOB, label VARCHAR
);
INSERT INTO customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'), (3, 2, 300.25, '2024-03-04 12:00:00');
INSERT INTO types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, true, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10 12:30:00+00', '13:45:30', '{"a":1}', '\\x01\\x02'::BLOB, 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
`;

/** The folder of the test's own files. */
export const base = mkdtempSync(join(tmpdir(), "novi-duckdb-"));
/** The folder files may be read from (`NOVI_FILE_ROOTS`). */
export const root = join(base, "data");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
/** The fixture's database file. */
export const path = join(root, "fixture.duckdb");
/** A CSV file of sales. */
export const csv = join(root, "sales.csv");
/** A Parquet file of events. */
export const parquet = join(root, "events.parquet");
/** A JSON file of people. */
export const json = join(root, "people.json");
/** A CSV file no data source names. */
export const other = join(root, "other.csv");
writeFileSync(csv, "region,amount\nNorth,10.5\nSouth,20\n");
writeFileSync(other, "secret\nhidden\n");
writeFileSync(join(outside, "elsewhere.csv"), "a\n1\n");
writeFileSync(join(root, "report.xlsx"), "not really a spreadsheet");
writeFileSync(
  join(root, "notes.txt"),
  "These are notes, not a database, and long enough to have a header.",
);
writeFileSync(json, '[{"name": "Ann", "age": 31}, {"name": "Bo", "age": 27}]');
afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeAll(async () => {
  const instance = await DuckDBInstance.create(path);
  const connection = await instance.connect();
  await connection.run(FIXTURE);
  await connection.run(
    `COPY (SELECT range AS id, 'event ' || range AS name FROM range(3)) TO '${parquet}' (FORMAT parquet)`,
  );
  connection.closeSync();
  instance.closeSync();
});

/** What the server gives the driver: the roots. */
export const context = contextFor("duckdb", { fileRoots: [root] });

export const DUCKDB: ConformanceDescriptor = {
  id: "duckdb",
  instances: [
    {
      name: "DuckDB",
      start: async (): Promise<Engine> => ({
        driver: duckdbDriver(),
        config: { path, maxConnections: 1 },
        context,
        param: (n) => `$${n}`,
        slowQuery: "SELECT sum(hash(i)) FROM range(1000000000000) t(i)",
        manyRows: (count) =>
          `SELECT i + 1 AS x, 'row ' || (i + 1) AS label FROM range(${count}) t(i)`,
        wideRows: (count, width) =>
          `SELECT i + 1 AS x, repeat('x', ${width}) AS label FROM range(${count}) t(i)`,
        unevenRows: (count, most) =>
          `SELECT i + 1 AS x, repeat('x', CAST(((i + 1) * 7919) % ${most} AS BIGINT)) AS label FROM range(${count}) t(i)`,
        denseRows: (count) => `SELECT CAST(i % 2 AS UHUGEINT) AS x FROM range(${count}) t(i)`,
        schema: "main",
        comments: true,
        wideDecimals: true,
        timeBounds: [
          ["SELECT DATE '0001-12-31 (BC)'", Date.parse("0000-12-31")],
          ["SELECT TIMESTAMP '0001-12-31 (BC) 09:01:00'", -62135650740000],
          ["SELECT TIMESTAMPTZ '0001-01-01 00:00:00+01'", -62135600400000],
          ["SELECT TIMESTAMP '10000-01-01 00:00:00'", Date.parse("+010000-01-01")],
          ["SELECT TIME '00:00:00'", "00:00:00"],
          ["SELECT TIME '24:00:00'", "24:00:00"],
          ["SELECT TIMETZ '00:00:00+14:59'", "00:00:00+14:59"],
          ["SELECT TIMETZ '24:00:00+00'", "24:00:00+00"],
          ["SELECT make_timestamp_ns(-9223372036854775806)", -9223372036855],
          ["SELECT make_timestamp_ns(9223372036854775806)", 9223372036854],
          ["SELECT DATE '275760-09-13'", 8.64e15],
          ["SELECT TIMESTAMPTZ '275760-09-13 00:00:00+00'", 8.64e15],
          ...["DATE", "TIMESTAMP", "TIMESTAMPTZ"].flatMap((type) =>
            ["infinity", "-infinity"].map(
              (value) => [`SELECT ${type} '${value}'`, null] as [string, null],
            ),
          ),
          ["SELECT DATE '271822-04-20 (BC)'", -8.64e15],
          ["SELECT DATE '5877642-06-25 (BC)'", null],
          ["SELECT DATE '5881580-07-10'", null],
          ["SELECT TIMESTAMP '290309-12-21 (BC) 19:59:05.224194'", null],
          ["SELECT TIMESTAMP '294247-01-10 04:00:54.775806'", null],
          ["SELECT TIMESTAMPTZ '290309-12-21 (BC) 19:59:05.224194+00'", null],
          ["SELECT TIMESTAMPTZ '294247-01-10 04:00:54.775806+00'", null],
        ],
        createdAt: "local",
        stopWithinMs: 1500,
        engineLimit: {
          lacking: "DuckDB has no time limit of its own: the driver interrupts a statement",
        },
        rowPastRoom: "engine",
        confirmsStops: true,
        running: {
          lacking: "DuckDB has no separate process list of statements",
        },
        failsAfterReading: { lacking: "DuckDB does not say what a statement read" },
        failures: [
          {
            name: "a missing file",
            config: { path: join(root, "missing.duckdb") },
            code: "datasource-unavailable",
            message: /no file/,
          },
          {
            name: "a file that is not a database",
            config: { path: join(root, "notes.txt") },
            code: "datasource-unavailable",
            message: /DuckDB/,
          },
          {
            name: "a data file outside the roots",
            config: { dataFiles: join(outside, "elsewhere.csv") },
            code: "forbidden",
            message: /NOVI_FILE_ROOTS/,
          },
          {
            name: "a data file of an unknown kind",
            config: { dataFiles: join(root, "report.xlsx") },
            code: "invalid-request",
            message: /CSV, Parquet, and JSON/,
          },
          {
            name: "nothing to open",
            config: {},
            code: "invalid-request",
            message: /database file, data files, or both/,
          },
        ],
        stop: async () => undefined,
      }),
    },
  ],
};
