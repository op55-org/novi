import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance, DuckDBVarCharVector } from "@duckdb/node-api";
import { valueAt } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Connection,
  collect,
  createConnectContext,
  duckdbDriver,
  type IntrospectedTable,
} from "../src/index.ts";
import { describeConformance, type Engine } from "./support/conformance.ts";
import { TEST_RUN } from "./support/run-id.ts";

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

const base = mkdtempSync(join(tmpdir(), "novi-duckdb-"));
const root = join(base, "data");
const outside = join(base, "outside");
mkdirSync(root);
mkdirSync(outside);
const path = join(root, "fixture.duckdb");
const csv = join(root, "sales.csv");
const parquet = join(root, "events.parquet");
const json = join(root, "people.json");
const other = join(root, "other.csv");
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

const context = createConnectContext({ fileRoots: [root] });

describeConformance(
  "DuckDB",
  async (): Promise<Engine> => ({
    driver: duckdbDriver(),
    config: { path, maxConnections: 1 },
    context,
    param: (n) => `$${n}`,
    slowQuery: "SELECT sum(hash(i)) FROM range(1000000000000) t(i)",
    manyRows: (count) => `SELECT i + 1 AS x, 'row ' || (i + 1) AS label FROM range(${count}) t(i)`,
    wideRows: (count, width) =>
      `SELECT i + 1 AS x, repeat('x', ${width}) AS label FROM range(${count}) t(i)`,
    denseRows: (count) => `SELECT CAST(i % 2 AS UHUGEINT) AS x FROM range(${count}) t(i)`,
    schema: "main",
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    stopWithinMs: 1500,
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
);

describe("DuckDB's reading of large values", { timeout: 30_000 }, () => {
  it("measures text where DuckDB keeps it, and never makes a string of one too large", async () => {
    const connection = await duckdbDriver().connect({ dataFiles: csv }, context);
    const made = vi.spyOn(DuckDBVarCharVector.prototype, "getItem");
    try {
      const handle = await connection.run(
        {
          kind: "sql",
          text: "SELECT 'small' AS a, repeat('x', 16777216) AS b, NULL::VARCHAR AS c",
          params: [],
          kinds: [],
        },
        {
          runId: TEST_RUN,
          signal: new AbortController().signal,
          timeoutMs: 10_000,
          maxBytes: 1024,
        },
      );
      const rows: unknown[][] = [];
      for await (const batch of handle.batches) rows.push(...batch);
      expect(rows).toEqual([["small", { oversize: 16777219 }, null]]);
      const longest = Math.max(...made.mock.results.map((result) => String(result.value).length));
      expect(longest).toBeLessThan(1024);
    } finally {
      made.mockRestore();
      await connection.close();
    }
  });
});

describe("DuckDB's reading of a row of large values", { timeout: 30_000 }, () => {
  /** Runs `text` with a budget of `maxBytes`; the rows, and the length of each string DuckDB was asked to make. */
  async function read(text: string, maxBytes: number) {
    const connection = await duckdbDriver().connect({ dataFiles: csv }, context);
    const made = vi.spyOn(DuckDBVarCharVector.prototype, "getItem");
    try {
      const handle = await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000, maxBytes },
      );
      const rows: unknown[][] = [];
      for await (const batch of handle.batches) rows.push(...batch);
      const lengths = made.mock.results.map((result) => String(result.value ?? "").length);
      return { rows, lengths };
    } finally {
      made.mockRestore();
      await connection.close();
    }
  }

  it("does not make a large text because a list stands beside it", async () => {
    const { rows, lengths } = await read(
      "SELECT [1, 2] AS l, repeat('x', 16777216) AS b, {'k': 'v'} AS s",
      1024,
    );
    expect(rows).toEqual([["[1,2]", { oversize: 16777219 }, '{"k":"v"}']]);
    expect(Math.max(...lengths)).toBeLessThan(1024);
  });

  it("takes in no more of a row's texts than the row may hold, though each would fit alone", async () => {
    const columns = Array.from({ length: 8 }, (_, c) => `repeat('a', 1048576) AS c${c}`);
    const { rows, lengths } = await read(`SELECT ${columns.join(", ")}`, 1024 * 1024);
    // The row is past the budget: it ends the result, and its texts were not all made on the way.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.some((value) => typeof value === "object" && value !== null)).toBe(true);
    const total = lengths.reduce((sum, length) => sum + length, 0);
    expect(total).toBeLessThanOrEqual(1024 * 1024 + 64 * 1024);
  });
});

describe("DuckDB's binding of values", { timeout: 30_000 }, () => {
  it("binds a whole double past 64 bits as the double it is", async () => {
    const connection = await duckdbDriver().connect({ dataFiles: csv }, context);
    try {
      const handle = await connection.run(
        {
          kind: "sql",
          text: "SELECT CAST($1 AS DOUBLE) = 1e300, CAST($2 AS DOUBLE) = -1e300, $3 + 1",
          params: [1e300, -1e300, 2 ** 40],
          kinds: ["number", "number", "integer"],
        },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const rows: unknown[][] = [];
      for await (const batch of handle.batches) rows.push(...batch);
      expect(rows).toEqual([[true, true, 2n ** 40n + 1n]]);
    } finally {
      await connection.close();
    }
  });
});

describe("DuckDB data files and lockdown", { timeout: 30_000 }, () => {
  let connection: Connection;
  const limits = { maxRows: 100, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
  const run = async (text: string) =>
    collect(
      await connection.run(
        { kind: "sql", text, params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      ),
      limits,
    );

  beforeAll(async () => {
    connection = await duckdbDriver().connect(
      { path, dataFiles: `${csv}\n${parquet}\n\n${json}` },
      context,
    );
  });
  afterAll(() => connection?.close());

  it("offers each data file as a table named after it", async () => {
    const tables: IntrospectedTable[] = [];
    for await (const page of connection.introspect()) tables.push(...page);
    const names = tables.map((table) => table.name);
    expect(names).toEqual(
      expect.arrayContaining(["sales", "events", "people", "customers", "orders"]),
    );
    const sales = tables.find((table) => table.name === "sales");
    expect(sales?.columns.map((column) => [column.name, column.baseType])).toEqual([
      ["region", "string"],
      ["amount", "float"],
    ]);
    const result = await run("SELECT sum(amount) AS total FROM sales");
    expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(30.5);
    expect((await run("SELECT count(*) AS n FROM events")).columns[0]?.data).toEqual([3]);
    expect((await run("SELECT max(age) AS oldest FROM main.people")).columns[0]?.data).toEqual([
      31,
    ]);
  });

  it("joins data files with the database's tables", async () => {
    const result = await run("SELECT count(*) AS n FROM customers, sales");
    expect(result.columns[0]?.data).toEqual([6]);
  });

  it.each([
    ["reading a file outside the roots", "SELECT * FROM read_csv('/etc/passwd')"],
    [
      "reading a file inside the roots that is not one of the source's",
      `SELECT * FROM read_csv('${other}')`,
    ],
    ["listing files", `SELECT * FROM glob('${root}/*')`],
    ["attaching a database", `ATTACH '${join(root, "new.duckdb")}' AS other`],
    ["copying out", `COPY (SELECT 1) TO '${join(root, "out.csv")}'`],
    ["installing an extension", "INSTALL httpfs"],
    ["loading an extension", "LOAD httpfs"],
    ["changing a setting", "SET enable_external_access = true"],
    ["creating a table", "CREATE TABLE t (a INTEGER)"],
    ["exporting", `EXPORT DATABASE '${join(root, "dump")}'`],
  ])("refuses %s", async (_, text) => {
    await expect(run(text)).rejects.toMatchObject({ code: "invalid-query" });
    expect(existsSync(join(root, "out.csv"))).toBe(false);
    expect(existsSync(join(root, "new.duckdb"))).toBe(false);
    expect(existsSync(join(root, "dump"))).toBe(false);
  });

  it("keeps its settings locked", async () => {
    const result = await run(
      "SELECT current_setting('enable_external_access') AS external, current_setting('lock_configuration') AS locked, current_setting('autoload_known_extensions') AS autoload",
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([false, true, false]);
  });

  it("names nothing of the server user's home in its settings, and keeps no secret in a file", async () => {
    const result = await run(
      "SELECT current_setting('home_directory') AS home, current_setting('secret_directory') AS secrets, current_setting('allow_persistent_secrets') AS persistent",
    );
    expect(result.columns.map((column) => valueAt(column.data, 0))).toEqual([
      "/nonexistent",
      "/nonexistent/secrets",
      false,
    ]);
    const home = homedir().replaceAll("'", "''");
    const naming = await run(
      `SELECT count(*) AS n FROM duckdb_settings() WHERE position('${home}' IN value) > 0`,
    );
    expect(naming.columns[0]?.data).toEqual([0]);
  });

  it("refuses a data file named like a table in the database", async () => {
    const clash = join(root, "customers.csv");
    writeFileSync(clash, "a\n1\n");
    const source = await duckdbDriver().connect({ path, dataFiles: clash }, context);
    await expect(source.test()).rejects.toMatchObject({
      code: "invalid-request",
      message: expect.stringMatching(/Rename the file/),
    });
    await source.close();
  });

  it("reads data files alone, without a database file", async () => {
    const source = await duckdbDriver().connect({ dataFiles: csv }, context);
    try {
      const handle = await source.run(
        { kind: "sql", text: "SELECT region FROM sales ORDER BY region", params: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
      );
      const result = await collect(handle, limits);
      expect([0, 1].map((row) => valueAt(result.columns[0]?.data ?? [], row))).toEqual([
        "North",
        "South",
      ]);
      await expect(
        source.run(
          { kind: "sql", text: "CREATE TABLE t AS SELECT 1", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 5000 },
        ),
      ).rejects.toMatchObject({ code: "invalid-query" });
    } finally {
      await source.close();
    }
  });
});

describe("DuckDB's disk for queries that outgrow memory", { timeout: 120_000 }, () => {
  const work = join(base, "work");
  const spilling = createConnectContext({
    fileRoots: [root],
    workDirectory: async () => {
      mkdirSync(work, { recursive: true });
      return work;
    },
  });
  /** Distinct values of more rows than 128 MB of memory can count at once. */
  const HEAVY = "SELECT count(DISTINCT i) AS n FROM range(30000000) t(i)";
  const limits = { maxRows: 10, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
  const run = async (connection: Connection, text: string) =>
    collect(
      await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 100_000 },
      ),
      limits,
    );

  it("fails such a query without it, which is the default", async () => {
    const connection = await duckdbDriver().connect({ path, memoryLimitMb: 128 }, spilling);
    try {
      await expect(run(connection, HEAVY)).rejects.toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(/more memory/),
      });
      expect(existsSync(work) ? readdirSync(work) : []).toEqual([]);
    } finally {
      await connection.close();
    }
  });

  it("finishes it with the option on, within its own cap, and empties the folder", async () => {
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "left-over.tmp"), "from before");
    const connection = await duckdbDriver().connect(
      { path, memoryLimitMb: 128, spill: true, spillLimitGb: 3 },
      spilling,
    );
    try {
      const capped = await run(
        connection,
        "SELECT current_setting('max_temp_directory_size') AS cap, current_setting('temp_directory') AS dir",
      );
      // DuckDB shows 3 GB (decimal) in binary units.
      expect(valueAt(capped.columns[0]?.data ?? [], 0)).toBe("2.7 GiB");
      expect(valueAt(capped.columns[1]?.data ?? [], 0)).toBe(work);
      // Emptied when the source opened.
      expect(readdirSync(work)).not.toContain("left-over.tmp");
      const result = await run(connection, HEAVY);
      expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(30_000_000);
    } finally {
      await connection.close();
    }
    expect(readdirSync(work)).toEqual([]);
  });

  it("uses no disk when the server gives the source no folder", async () => {
    const connection = await duckdbDriver().connect(
      { path, memoryLimitMb: 128, spill: true },
      createConnectContext({ fileRoots: [root] }),
    );
    try {
      const dir = await run(connection, "SELECT current_setting('temp_directory') AS dir");
      expect(valueAt(dir.columns[0]?.data ?? [], 0)).toBe("");
    } finally {
      await connection.close();
    }
  });
});
