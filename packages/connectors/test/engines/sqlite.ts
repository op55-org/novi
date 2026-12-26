import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_FUNCTIONS } from "@novi/core";
import { afterAll } from "vitest";
import { sqliteDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * SQLite's part in the drivers' tests: a database file in a folder of the
 * test's own, made with the conformance fixture, beside files that are not
 * databases and a folder outside the roots.
 */

const FIXTURE = `
CREATE TABLE bounds(day DATE, local_ts DATETIME, instant DATETIME, clock TIME, beyond DATE);
INSERT INTO bounds VALUES ('271822-04-20 BC','275760-09-13 00:00','0001-01-01T00:00+01','24:00:00','275760-09-14');
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers (id),
  total DECIMAL(12, 2),
  created_at DATETIME
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
CREATE TABLE branches (region INTEGER NOT NULL, number INTEGER NOT NULL, PRIMARY KEY (region, number));
CREATE TABLE visits (
  id INTEGER PRIMARY KEY, region INTEGER, branch INTEGER,
  FOREIGN KEY (region, branch) REFERENCES branches (region, number)
);
CREATE TABLE types_demo (
  id INTEGER PRIMARY KEY, small_int INTEGER, big_int BIGINT, ratio REAL, amount DECIMAL(12, 2),
  wide TEXT, flag BOOLEAN, day DATE, local_ts DATETIME, instant DATETIME, clock TIME, doc JSON,
  bytes BLOB, label TEXT
);
INSERT INTO customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00'), (2, 1, 150, '2024-02-03 11:00:00'), (3, 2, 300.25, '2024-03-04 12:00:00');
INSERT INTO types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, '12345678901234567890.123', 1, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10T12:30:00Z', '13:45:30', '{"a":1}', x'0102', 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
`;

const base = mkdtempSync(join(tmpdir(), "novi-sqlite-"));
/** The folder files may be read from (`NOVI_FILE_ROOTS`). */
export const root = join(base, "data");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
/** The fixture's database file. */
export const path = join(root, "fixture.db");
const db = new DatabaseSync(path);
db.exec(FIXTURE);
db.close();
writeFileSync(
  join(root, "notes.txt"),
  "These are not a database, but they are long enough to be read as a file header.",
);
writeFileSync(join(outside, "elsewhere.db"), "");
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** Every function Novi has for SQLite, as the SQLite dialect asks for them. */
export const ALL_FUNCTIONS = [
  ...Object.keys(SQLITE_FUNCTIONS.scalar),
  ...Object.keys(SQLITE_FUNCTIONS.aggregate),
];
/** What the server gives the driver: the roots, and every function the dialect asks for. */
export const context = contextFor("sqlite", {
  fileRoots: [root],
  session: { functions: ALL_FUNCTIONS },
});

export const SQLITE: ConformanceDescriptor = {
  id: "sqlite",
  instances: [
    {
      name: "SQLite",
      start: async (): Promise<Engine> => ({
        driver: sqliteDriver(),
        config: { path, maxConnections: 1 },
        context,
        param: () => "?",
        slowQuery:
          "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c WHERE x % 5000000 = 0",
        manyRows: (count) =>
          `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x, 'row ' || x AS label FROM c`,
        wideRows: (count, width) =>
          `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x, replace(hex(zeroblob(${width})), '00', 'x') AS label FROM c`,
        unevenRows: (count, most) =>
          `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x, replace(hex(zeroblob((x * 7919) % ${most})), '00', 'x') AS label FROM c`,
        denseRows: (count) =>
          `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x % 2 AS x FROM c`,
        schema: null,
        comments: { lacking: "SQLite keeps no comments on tables or columns" },
        wideDecimals: {
          lacking: "SQLite keeps a decimal as a double or a whole number of 64 bits",
        },
        engineLimit: {
          lacking: "SQLite has no time limit of its own: the driver stops a statement",
        },
        timeBounds: [
          ["SELECT day FROM bounds", -8.64e15],
          ["SELECT local_ts FROM bounds", 8.64e15],
          ["SELECT instant FROM bounds", -62135600400000],
          ["SELECT clock FROM bounds", "24:00:00"],
          ["SELECT beyond FROM bounds", null],
        ],
        createdAt: "iso-text",
        stopWithinMs: 1500,
        rowPastRoom: "engine",
        confirmsStops: true,
        running: {
          lacking: "SQLite has no separate process list of statements",
        },
        failsAfterReading: { lacking: "SQLite does not say what a statement read" },
        failures: [
          {
            name: "a missing file",
            config: { path: join(root, "missing.db") },
            code: "datasource-unavailable",
            message: /no file/,
          },
          {
            name: "a file outside the roots",
            config: { path: join(outside, "elsewhere.db") },
            code: "forbidden",
            message: /NOVI_FILE_ROOTS/,
          },
          {
            name: "a file that is not a database",
            config: { path: join(root, "notes.txt") },
            code: "datasource-unavailable",
            message: /not a SQLite database/,
          },
          {
            name: "a relative path",
            config: { path: "fixture.db" },
            code: "datasource-unavailable",
            message: /full path/,
          },
          {
            name: "no path",
            config: {},
            code: "invalid-request",
            message: /path of the SQLite file/,
          },
        ],
        stop: async () => undefined,
      }),
    },
  ],
};
