import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SQLITE_FUNCTIONS, valueAt } from "@novi/core";
import { afterAll, describe, expect, it } from "vitest";
import { collect, createConnectContext, type StopOutcome, sqliteDriver } from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";
import { TEST_RUN } from "./support/run-id.ts";

const FIXTURE = `
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers (id),
  total DECIMAL(12, 2),
  created_at DATETIME
);
CREATE VIEW big_orders AS SELECT * FROM orders WHERE total > 100;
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
const root = join(base, "data");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
const path = join(root, "fixture.db");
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
const ALL_FUNCTIONS = [
  ...Object.keys(SQLITE_FUNCTIONS.scalar),
  ...Object.keys(SQLITE_FUNCTIONS.aggregate),
];
const context = createConnectContext({
  fileRoots: [root],
  session: { functions: ALL_FUNCTIONS },
});

describeConformance(
  "SQLite",
  async (): Promise<Engine> => ({
    driver: sqliteDriver(),
    config: { path, maxConnections: 1 },
    context,
    param: () => "?",
    // Each row takes many steps, so the thread returns to JavaScript between
    // them and a stopped worker exits soon.
    slowQuery:
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c WHERE x % 5000000 = 0",
    manyRows: (count) =>
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x, 'row ' || x AS label FROM c`,
    wideRows: (count, width) =>
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x, replace(hex(zeroblob(${width})), '00', 'x') AS label FROM c`,
    denseRows: (count) =>
      `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${count}) SELECT x % 2 AS x FROM c`,
    schema: null,
    comments: false,
    wideDecimals: false,
    createdAt: "iso-text",
    stopWithinMs: 1500,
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
      { name: "no path", config: {}, code: "invalid-request", message: /path of the SQLite file/ },
    ],
    stop: async () => undefined,
  }),
);

const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

describe("SQLite specifics", () => {
  const run = async (text: string, params: (string | number | boolean | null)[] = []) => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      return await collect(
        await connection.run(
          { kind: "sql", text, params },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
    } finally {
      await connection.close();
    }
  };

  it("types expressions from their values", async () => {
    const result = await run(
      "SELECT count(*) AS n, avg(total) AS mean, 'x' || 1 AS text, NULL AS missing FROM orders",
    );
    expect(result.columns.map((column) => column.baseType)).toEqual([
      "integer",
      "float",
      "string",
      "unknown",
    ]);
    expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(3);
  });

  it("has the zone functions the SQLite dialect calls outside UTC on every connection", async () => {
    const instant = Date.UTC(2026, 6, 1, 22, 15, 30, 250);
    const result = await run(
      "SELECT novi_to_zone(?, 'Europe/Podgorica') AS local, novi_from_zone(?, 'Europe/Podgorica') AS instant",
      [instant, "2026-07-02 00:15:30.250"],
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
      "2026-07-02 00:15:30.250",
      instant,
    ]);
  });

  it("registers exactly the functions its session names", async () => {
    const names = ALL_FUNCTIONS;
    const listed = await run(
      `SELECT name FROM pragma_function_list WHERE name LIKE 'novi\\_%' ESCAPE '\\' ORDER BY name`,
    );
    const found = new Set(
      Array.from({ length: listed.rowCount }, (_, index) =>
        valueAt(listed.columns[0]?.data ?? [], index),
      ),
    );
    expect([...found].sort()).toEqual([...names].sort());
    const result = await run(
      "SELECT novi_round(1234.56, -2) AS rounded, novi_fold('École') AS folded, novi_var_samp(x) AS v FROM (SELECT 1000000002.5 AS x UNION ALL SELECT 999999997.5 UNION ALL SELECT 1000000000 UNION ALL SELECT 1000000009)",
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
      1200,
      "école",
      expect.closeTo(24.416666666666668, 6),
    ]);
  });

  it("registers only what the session names, and refuses a name it does not have", async () => {
    const own = createConnectContext({ fileRoots: [root], session: { functions: ["novi_fold"] } });
    const connection = await sqliteDriver().connect({ path }, own);
    try {
      const listed = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT name FROM pragma_function_list WHERE name LIKE 'novi\\_%' ESCAPE '\\'",
            params: [],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
      expect(valueAt(listed.columns[0]?.data ?? [], 0)).toBe("novi_fold");
      expect(listed.rowCount).toBe(1);
    } finally {
      await connection.close();
    }
    const unknown = createConnectContext({ fileRoots: [root], session: { functions: ["nope"] } });
    await expect(sqliteDriver().connect({ path }, unknown)).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("binds whole numbers as integers, so arithmetic with them stays whole", async () => {
    const connection = await sqliteDriver().connect({ path }, context);
    try {
      const result = await collect(
        await connection.run(
          {
            kind: "sql",
            text: "SELECT 9223372036854775806 + ? AS whole, typeof(?) AS kind",
            params: [1, 2],
            kinds: ["integer", "integer"],
          },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
        limits,
      );
      // As a double, the sum would be 9223372036854775808.
      expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
        "9223372036854775807",
        "integer",
      ]);
    } finally {
      await connection.close();
    }
  });

  it("binds booleans as 1 and 0", async () => {
    const result = await run("SELECT ? AS yes, ? AS no", [true, false]);
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([1, 0]);
  });

  it("reads the declared types of a view's columns", async () => {
    const result = await run("SELECT * FROM big_orders ORDER BY id");
    expect(result.columns.map((column) => column.baseType)).toEqual([
      "integer",
      "integer",
      "decimal",
      "datetime",
    ]);
  });

  it("refuses ATTACH, temporary tables, and settings even through a read-only connection", async () => {
    for (const text of [
      `ATTACH '${join(root, "other.db")}' AS other`,
      "CREATE TEMP TABLE t (a)",
      "PRAGMA query_only = OFF",
      `VACUUM INTO '${join(root, "copy.db")}'`,
    ]) {
      await expect(run(text)).rejects.toMatchObject({ code: "invalid-query" });
    }
  });

  it("reads row counts from ANALYZE's statistics, never by counting", async () => {
    const analyzed = join(root, "analyzed.db");
    const writer = new DatabaseSync(analyzed);
    writer.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a TEXT); CREATE INDEX t_a ON t (a);");
    writer.exec(
      "INSERT INTO t (a) SELECT 'x' FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 500) SELECT x FROM c)",
    );
    writer.exec("ANALYZE");
    writer.close();
    const connection = await sqliteDriver().connect({ path: analyzed }, context);
    try {
      const tables = [];
      for await (const page of connection.introspect()) tables.push(...page);
      expect(tables.map((table) => [table.name, table.rowEstimate])).toEqual([["t", 500]]);
      const plain = await sqliteDriver().connect({ path }, context);
      const unanalyzed = [];
      for await (const page of plain.introspect()) unanalyzed.push(...page);
      await plain.close();
      expect(unanalyzed.every((table) => table.rowEstimate === null)).toBe(true);
    } finally {
      await connection.close();
    }
  });
});

describe("a stopped SQLite run", () => {
  /** One step of many seconds: SQLite does not return to JavaScript until the count is done. */
  const LONG_STEP =
    "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 40000000) SELECT count(*) FROM c";

  it("answers at once, and keeps its thread counted until the thread has exited", async () => {
    const connection = await sqliteDriver().connect({ path, maxConnections: 1 }, context);
    try {
      const controller = new AbortController();
      const lingering: Promise<StopOutcome>[] = [];
      const running = connection.run(
        { kind: "sql", text: LONG_STEP, params: [] },
        {
          runId: TEST_RUN,
          signal: controller.signal,
          timeoutMs: 60_000,
          lingering: (stopped) => lingering.push(stopped),
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      const stoppedAt = Date.now();
      controller.abort();
      await expect(running).rejects.toMatchObject({ code: "query-cancelled" });
      expect(Date.now() - stoppedAt).toBeLessThan(200);
      expect(lingering).toHaveLength(1);
      let exitedAt = 0;
      void lingering[0]?.then(() => {
        exitedAt = Date.now();
      });
      // The pool has one place, still held by the stopping thread: the next
      // run starts only once it has exited, so threads never pile up.
      const next = await connection.run(
        { kind: "sql", text: "SELECT 1 AS one", params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 60_000 },
      );
      const startedAt = Date.now();
      const result = await collect(next, limits);
      expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(1);
      expect(exitedAt).toBeGreaterThan(0);
      expect(exitedAt).toBeLessThanOrEqual(startedAt);
      expect(exitedAt - stoppedAt).toBeGreaterThan(200);
    } finally {
      await connection.close();
    }
    // The long step cannot be interrupted and takes seconds on a busy machine.
  }, 30_000);
});
