import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DuckDBBlobVector, DuckDBPreparedStatement, DuckDBResult } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DUCKDB_VERSION, FILE_OPEN_WORDS } from "../src/drivers/duckdb/driver.ts";
import { openDuckdb } from "../src/drivers/duckdb/engine.ts";
import {
  type Connection,
  collect,
  duckdbDriver,
  type IntrospectedTable,
  isExhausted,
  syncedDriver,
  uploadedFiles,
} from "../src/index.ts";
import { base, context, csv, json, other, parquet, path, root } from "./engines/duckdb.ts";
import { contextFor } from "./support/languages.ts";
import { TEST_RUN } from "./support/run-id.ts";
import { valueAt } from "./support/values.ts";

describe("DuckDB's reading of large values", { timeout: 30_000 }, () => {
  it.each(["its last row is taken", "the reader leaves"])(
    "frees a chunk once %s",
    async (ending) => {
      const fetch = vi.spyOn(DuckDBResult.prototype, "fetchChunk");
      const connection = openDuckdb(
        { dataFiles: csv, memoryLimitMb: 128 },
        context,
        FILE_OPEN_WORDS,
      );
      try {
        // One chunk, more than one batch.
        const handle = await connection.run(
          { kind: "sql", text: "SELECT repeat('x', 1000000) AS n FROM range(10)", params: [] },
          { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
        );
        const chunk = await fetch.mock.results.at(-1)?.value;
        const rows = handle.batches[Symbol.asyncIterator]();
        await rows.next();
        expect(chunk.rowCount).toBe(10);
        if (ending === "the reader leaves") await rows.return?.();
        else while (chunk.rowCount > 0 && !(await rows.next()).done);
        expect(chunk.rowCount).toBe(0);
        await rows.return?.();
      } finally {
        fetch.mockRestore();
        await connection.close();
      }
    },
  );
  it.each([
    { ending: "oversize value", limit: { maxRowBytes: 16 }, cut: true },
    { ending: "byte limit", limit: { maxBytes: 16 }, cut: true },
    { ending: "reader return", limit: {}, cut: false },
  ])(
    "closes a native streaming result at the cut or on return ($ending)",
    async ({ limit, cut }) => {
      const connection = openDuckdb(
        { dataFiles: csv, memoryLimitMb: 128 },
        context,
        FILE_OPEN_WORDS,
      );
      try {
        const handle = await connection.run(
          {
            kind: "sql",
            text: "SELECT repeat(?, ?) AS n FROM range(10000)",
            params: ["x", 32],
            kinds: ["string", "integer"],
          },
          {
            runId: TEST_RUN,
            signal: new AbortController().signal,
            timeoutMs: 10_000,
            ...limit,
          },
        );
        const close = vi.spyOn(DuckDBResult.prototype, "closeSync");
        const destroy = vi.spyOn(DuckDBPreparedStatement.prototype, "destroySync");
        try {
          const rows = handle.batches[Symbol.asyncIterator]();
          const first = await rows.next();
          if (cut) expect(first).toMatchObject({ done: false, value: [[{ oversize: 35 }]] });
          else expect(first.done).toBe(false);
          expect(close).toHaveBeenCalledTimes(cut ? 1 : 0);
          expect(destroy).toHaveBeenCalledTimes(cut ? 1 : 0);
          await rows.return?.();
          expect(close).toHaveBeenCalledOnce();
          expect(destroy).toHaveBeenCalledOnce();
        } finally {
          close.mockRestore();
          destroy.mockRestore();
        }
      } finally {
        await connection.close();
      }
    },
  );

  it("says the version of the engine that computes, by which answers kept with a copy are known", async () => {
    const connection = openDuckdb({ dataFiles: csv }, context, FILE_OPEN_WORDS);
    try {
      expect(await connection.test()).toEqual({ version: `DuckDB ${DUCKDB_VERSION}` });
      expect(syncedDriver(uploadedFiles()).engineVersion).toBe(DUCKDB_VERSION);
    } finally {
      await connection.close();
    }
  });

  it("reads the bytes DuckDB stores for inline and out-of-line VARCHAR codes", async () => {
    const connection = openDuckdb({ dataFiles: csv }, context, FILE_OPEN_WORDS);
    try {
      const handle = await connection.run(
        {
          kind: "sql",
          text: `SELECT hex(code), code FROM (VALUES ('GB'),(chr(65279)||'GB'),
             (repeat(chr(65279),2)||'GB'),(chr(65279)||repeat('A',30)),('G'||chr(0)||'B')) AS codes(code)`,
          params: [],
          kinds: [],
        },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000 },
      );
      const stored = [];
      for await (const batch of handle.batches) {
        for (const [hex, code] of batch) {
          stored.push(hex);
          expect.soft(Buffer.from(String(code)).toString("hex").toUpperCase()).toBe(hex);
        }
      }
      expect(stored).toEqual([
        "4742",
        "EFBBBF4742",
        "EFBBBFEFBBBF4742",
        `EFBBBF${"41".repeat(30)}`,
        "470042",
      ]);
    } finally {
      await connection.close();
    }
  });

  it("measures text where DuckDB keeps it, and never makes a string of one too large", async () => {
    const connection = openDuckdb({ dataFiles: csv }, context, FILE_OPEN_WORDS);
    const made = vi.spyOn(DuckDBBlobVector.prototype, "getItemBytes");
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
      expect(made.mock.results.map((result) => result.value?.byteLength)).toEqual([5]);
    } finally {
      made.mockRestore();
      await connection.close();
    }
  });
});

describe("DuckDB's reading of a row of large values", { timeout: 30_000 }, () => {
  /** Runs `text` with a budget of `maxBytes`; the rows, and the length of each string DuckDB was asked to make. */
  async function read(text: string, maxBytes: number) {
    const connection = openDuckdb({ dataFiles: csv }, context, FILE_OPEN_WORDS);
    const made = vi.spyOn(DuckDBBlobVector.prototype, "getItemBytes");
    try {
      const handle = await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 10_000, maxBytes },
      );
      const rows: unknown[][] = [];
      for await (const batch of handle.batches) rows.push(...batch);
      const lengths = made.mock.results.map((result) => result.value?.byteLength ?? 0);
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
    // DuckDB keeps no table by a time: an administrator names its main one.
    expect(tables.every((table) => table.mainTime === null)).toBe(true);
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
  const spilling = contextFor("duckdb", {
    fileRoots: [root],
    workDirectory: async () => {
      mkdirSync(work, { recursive: true });
      return work;
    },
  });
  /** Distinct values of more rows than 128 MB of memory can count at once. */
  const HEAVY = "SELECT count(DISTINCT i) AS n FROM range(12000000) t(i)";
  const limits = { maxRows: 10, maxBytes: 1_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };
  const run = async (connection: Connection, text: string) =>
    collect(
      await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        { runId: TEST_RUN, signal: new AbortController().signal, timeoutMs: 100_000 },
      ),
      limits,
    );

  it("fails such a query without it, which is the default, as a statement past its resources", async () => {
    const connection = await duckdbDriver().connect({ path, memoryLimitMb: 128 }, spilling);
    try {
      const failed = await run(connection, HEAVY).then(
        () => null,
        (error: unknown) => error,
      );
      expect(failed).toMatchObject({
        code: "query-failed",
        message: expect.stringMatching(/more memory/),
        details: { databaseMessage: expect.stringMatching(/^Out of Memory Error/) },
      });
      // Declared so, the server can tell it from other failures without knowing DuckDB.
      expect(isExhausted(failed)).toBe(true);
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
      expect(valueAt(result.columns[0]?.data ?? [], 0)).toBe(12_000_000);
    } finally {
      await connection.close();
    }
    expect(readdirSync(work)).toEqual([]);
  });

  it("uses no disk when the server gives the source no folder", async () => {
    const connection = await duckdbDriver().connect(
      { path, memoryLimitMb: 128, spill: true },
      contextFor("duckdb", { fileRoots: [root] }),
    );
    try {
      const dir = await run(connection, "SELECT current_setting('temp_directory') AS dir");
      expect(valueAt(dir.columns[0]?.data ?? [], 0)).toBe("");
    } finally {
      await connection.close();
    }
  });
});

it.each([
  ["", "SELECT TYPE 'INTEGER'", []],
  [", within a list and beside a parameter", "SELECT [TYPE 'INTEGER'], ? FROM range(5000)", [1]],
])(
  "gives back the connection of a query with a column of a type the library does not know%s",
  async (_, text, params) => {
    const connection = await duckdbDriver().connect({ path, maxConnections: 1 }, context);
    const run = (text: string, params: number[] = []) =>
      connection.run(
        { kind: "sql", text, params },
        { runId: TEST_RUN, timeoutMs: 10_000, signal: new AbortController().signal },
      );
    try {
      await expect(run(text, params)).rejects.toMatchObject({ code: "query-failed" });
      const handle = await run("SELECT 1");
      const rows = handle.batches[Symbol.asyncIterator]();
      expect(await rows.next()).toEqual({ done: false, value: [[1]] });
      await rows.return?.();
    } finally {
      await connection.close();
    }
  },
);

it("interrupts just one of two statements in a single host", async () => {
  const hosts = channel("novi.engine.host");
  let starts = 0;
  const observe = () => starts++;
  hosts.subscribe(observe);
  const connection = await duckdbDriver().connect({ path, maxConnections: 2 }, context);
  const options = { runId: TEST_RUN, timeoutMs: 10000, signal: new AbortController().signal };
  try {
    const other = await connection.run(
      { kind: "sql", text: "SELECT range FROM range(5000)", params: [] },
      options,
    );
    const rows = other.batches[Symbol.asyncIterator]();
    expect((await rows.next()).done).toBe(false);
    const controller = new AbortController();
    const stops: Promise<unknown>[] = [];
    const slow = connection.run(
      { kind: "sql", text: "SELECT sum(hash(i)) FROM range(1000000000000) t(i)", params: [] },
      { ...options, signal: controller.signal, lingering: (stop) => stops.push(stop) },
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    await expect(slow).rejects.toMatchObject({ code: "query-cancelled" });
    await expect(stops[0]).resolves.toEqual({ confirmed: true });
    expect((await rows.next()).done).toBe(false);
    await rows.return?.();
    expect(starts).toBe(1);
  } finally {
    hosts.unsubscribe(observe);
    await connection.close();
  }
});

it("names its pool's size in what it refuses, apart from the queries Novi runs at once", async () => {
  const open = async () => duckdbDriver().connect({ path, maxConnections: 17 }, context);
  await expect(open()).rejects.toThrow("Connections at most must be a whole number from 1 to 16.");
});
