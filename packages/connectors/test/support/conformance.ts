import { type ColumnData, type FormValue, valueAt } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BATCH_BYTES, valueBytes } from "../../src/batch-bytes.ts";
import {
  type ConnectContext,
  type Connection,
  collect,
  type Driver,
  type DriverValue,
  type IntrospectedTable,
  type RunHandle,
} from "../../src/index.ts";

/**
 * The suite every driver passes. Each engine's test file starts the engine
 * with the fixture below written in its own SQL, and describes how to reach
 * it; the suite checks behaviour that must not differ between engines.
 *
 * The fixture:
 *
 * - `customers (id, name)`: 3 rows; the table's comment is "People who buy"
 *   and `name`'s is "Full name", where the engine keeps comments.
 * - `orders (id, customer_id -> customers.id, total, created_at)`: 3 rows.
 * - `big_orders`: a view of orders with `total > 100`.
 * - `types_demo`: one row of every base type and one row of nulls, below.
 */
export interface Engine {
  driver: Driver;
  /** Settings that reach the fixture, with one connection at most, so that a leak shows. */
  config: FormValue;
  context: ConnectContext;
  /** The placeholder for the `n`th parameter, from 1. */
  param(n: number): string;
  /** One statement that keeps the engine busy for several seconds. */
  slowQuery: string;
  /** One statement that returns `count` rows of `(number, text)`. */
  manyRows(count: number): string;
  /** One statement that returns `count` rows of `(number, text of `width` characters)`. */
  wideRows(count: number, width: number): string;
  /**
   * A statement that returns the engine's own time limit for the statement
   * running it, in milliseconds; absent where the engine has none.
   */
  engineLimit?: string;
  /** The schema the fixture's tables are in; null where the engine has none. */
  schema: string | null;
  /** Whether the engine keeps comments on tables and columns. */
  comments: boolean;
  /** Whether the engine holds decimals wider than a double (SQLite does not). */
  wideDecimals: boolean;
  /** Settings that fail, with the error code and words the message must hold. */
  failures: {
    name: string;
    config: FormValue;
    context?: ConnectContext;
    code: string;
    message: RegExp;
  }[];
  /** How long a stopped run may take to come back, in milliseconds. */
  stopWithinMs: number;
  stop(): Promise<void>;
}

const NY = "America/New_York";
const utc = (text: string) => Date.parse(text);
const signal = () => new AbortController().signal;
const run = (
  connection: Connection,
  text: string,
  params: (string | number | boolean | null)[] = [],
  timeoutMs = 20_000,
) => connection.run({ kind: "sql", text, params }, { signal: signal(), timeoutMs });
const limits = { maxRows: 10_000, maxBytes: 10_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

async function rowsOf(handle: RunHandle, timeZone = "UTC") {
  const result = await collect(handle, { ...limits, timeZone });
  return result;
}

const at = (data: ColumnData | undefined, row: number) =>
  data === undefined ? undefined : valueAt(data, row);

/** The error a promise rejects with, or a failure if it resolves. */
async function failure(work: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await work;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("Expected the work to fail.");
}

/** Runs `text` to its end and returns the error it ended with, and how long it took. */
async function stopped(work: () => Promise<RunHandle>): Promise<{ code?: string; ms: number }> {
  const started = Date.now();
  try {
    const handle = await work();
    for await (const _ of handle.batches) {
      // Read everything.
    }
  } catch (error) {
    return { code: (error as { code?: string }).code, ms: Date.now() - started };
  }
  return { code: undefined, ms: Date.now() - started };
}

export function describeConformance(name: string, start: () => Promise<Engine>): void {
  describe(`${name} conformance`, { timeout: 60_000 }, () => {
    let engine: Engine;
    let connection: Connection;

    beforeAll(async () => {
      engine = await start();
      connection = await engine.driver.connect(engine.config, engine.context);
    }, 60_000);

    afterAll(async () => {
      await connection?.close();
      await engine?.stop();
    });

    it("reaches the database and names its version", async () => {
      const { version } = await connection.test();
      expect(version.length).toBeGreaterThan(3);
    });

    it("hands over every base type, and nulls, alike", async () => {
      const handle = await run(connection, "SELECT * FROM types_demo ORDER BY id");
      const result = await rowsOf(handle, NY);
      expect(result.rowCount).toBe(2);
      const column = (columnName: string) => {
        const found = result.columns.find((candidate) => candidate.name === columnName);
        if (found === undefined) throw new Error(`No column ${columnName}`);
        return found;
      };
      const expectations: [string, string[], unknown][] = [
        ["small_int", ["integer"], 42],
        ["ratio", ["float"], 1.25],
        ["amount", ["decimal"], 12345.67],
        ["flag", ["boolean"], true],
        ["day", ["date"], utc("2024-03-10T05:00:00Z")],
        ["local_ts", ["datetime"], utc("2024-03-10T12:30:00Z")],
        ["instant", ["datetime"], utc("2024-03-10T12:30:00Z")],
        ["clock", ["time"], "13:45:30"],
        ["bytes", ["binary"], "<2 bytes>"],
        ["label", ["string"], "héllo"],
      ];
      for (const [columnName, baseTypes, value] of expectations) {
        const found = column(columnName);
        expect({ columnName, baseType: found.baseType }).toEqual({
          columnName,
          baseType: expect.toBeOneOf(baseTypes),
        });
        expect({ columnName, value: at(found.data, 0) }).toEqual({ columnName, value });
        expect({ columnName, missing: at(found.data, 1) }).toEqual({ columnName, missing: null });
      }
      const big = column("big_int");
      expect(big.encoding).toBe("string");
      expect(at(big.data, 0)).toBe("9007199254740993");
      expect(at(big.data, 1)).toBeNull();
      const doc = column("doc");
      expect(JSON.parse(String(at(doc.data, 0)))).toEqual({ a: 1 });
      expect(column("day").encoding).toBe("epoch-ms");
      expect(column("flag").encoding).toBe("bool");
      if (engine.wideDecimals) {
        const wide = column("wide");
        expect(wide.lossy).toBe(true);
        expect(at(wide.data, 0)).toBe(Number("12345678901234567890.123"));
      }
    });

    it("hands over binary values as their length, never their content", async () => {
      const handle = await run(connection, "SELECT * FROM types_demo ORDER BY id");
      const index = handle.columns.findIndex((column) => column.name === "bytes");
      const values: DriverValue[] = [];
      for await (const batch of handle.batches) {
        for (const row of batch) values.push(row[index] ?? null);
      }
      expect(values[0]).not.toBeInstanceOf(Uint8Array);
      expect(values[0]).toEqual({ byteLength: 2 });
      expect(values[1]).toBeNull();
    });

    it("ends a batch at about BATCH_BYTES, whatever its row count", async () => {
      const handle = await run(connection, engine.wideRows(3000, 4000));
      const sizes: number[] = [];
      let rows = 0;
      for await (const batch of handle.batches) {
        rows += batch.length;
        let size = 0;
        for (const row of batch) for (const value of row) size += valueBytes(value);
        sizes.push(size);
      }
      expect(rows).toBe(3000);
      // Twelve megabytes in all: at least three batches, none much past the size.
      expect(sizes.length).toBeGreaterThanOrEqual(3);
      for (const size of sizes) expect(size).toBeLessThanOrEqual(BATCH_BYTES + 4100);
    });

    it("does not hand over a value larger than what the run may still read", async () => {
      const handle = await connection.run(
        { kind: "sql", text: engine.wideRows(5, 2000), params: [] },
        { signal: signal(), timeoutMs: 20_000, maxBytes: 3000 },
      );
      const iterator = handle.batches[Symbol.asyncIterator]();
      let batch: DriverValue[][] = [];
      try {
        const first = await iterator.next();
        batch = first.done ? [] : first.value;
      } finally {
        await iterator.return?.();
      }
      const [one, two] = batch;
      expect(String(one?.[1]).length).toBe(2000);
      // The second row's text is past what is left: only its size comes over.
      expect(two?.[1]).toEqual({ oversize: 2003 });
      const result = await collect(
        await connection.run(
          { kind: "sql", text: engine.wideRows(5, 2000), params: [] },
          { signal: signal(), timeoutMs: 20_000, maxBytes: 3000 },
        ),
        limits,
      );
      expect([result.rowCount, result.truncated]).toEqual([1, true]);
      const after = await rowsOf(await run(connection, "SELECT 4 AS four"));
      expect(at(after.columns[0]?.data, 0)).toBe(4);
    });

    it("binds parameters as values, never as SQL", async () => {
      const text = `SELECT name FROM customers WHERE id = ${engine.param(1)} OR name = ${engine.param(2)} ORDER BY id`;
      const result = await rowsOf(await run(connection, text, [1, "x' OR '1'='1"]));
      expect(result.rowCount).toBe(1);
      expect(at(result.columns[0]?.data, 0)).toBe("Ann Okafor");
      const quoted = await rowsOf(
        await run(connection, text, [999, "O'Brien; DROP TABLE customers"]),
      );
      expect(quoted.rowCount).toBe(1);
      expect(at(quoted.columns[0]?.data, 0)).toBe("O'Brien; DROP TABLE customers");
    });

    it("lists tables and views with columns, keys, and foreign keys", async () => {
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const byName = new Map(tables.map((table) => [table.name, table]));
      const customers = byName.get("customers");
      const orders = byName.get("orders");
      const view = byName.get("big_orders");
      expect(customers?.schema).toBe(engine.schema);
      expect(customers?.kind).toBe("table");
      expect(view?.kind).toBe("view");
      expect(customers?.columns.map((column) => column.name)).toEqual(["id", "name"]);
      expect(customers?.columns[0]).toMatchObject({
        primaryKey: true,
        baseType: "integer",
        position: 0,
      });
      expect(customers?.columns[1]).toMatchObject({
        primaryKey: false,
        nullable: false,
        baseType: "string",
      });
      expect(orders?.foreignKeys).toEqual([
        {
          column: "customer_id",
          references: { schema: engine.schema, table: "customers", column: "id" },
        },
      ]);
      const created = orders?.columns.find((column) => column.name === "created_at");
      expect(created?.baseType).toBe("datetime");
      expect(created?.temporalStorage).toBe(engine.schema === null ? "iso-text" : "local");
      const total = orders?.columns.find((column) => column.name === "total");
      expect(total?.baseType).toBe("decimal");
      if (engine.comments) {
        expect(customers?.description).toBe("People who buy");
        expect(customers?.columns[1]?.description).toBe("Full name");
      }
      expect(view?.columns.map((column) => column.name)).toEqual([
        "id",
        "customer_id",
        "total",
        "created_at",
      ]);
      // System catalogs are left out.
      expect(
        tables.every(
          (table) =>
            !/^(pg_|sqlite_|information_schema)/.test(`${table.schema ?? ""}${table.name}`),
        ),
      ).toBe(true);
    });

    it("refuses a second statement", async () => {
      for (const text of ["SELECT 1; SELECT 2", "SELECT 1; -- and\n SELECT 2"]) {
        expect((await failure(run(connection, text))).code).toBe("invalid-query");
      }
    });

    it("refuses writes, and nothing changes", async () => {
      const writes = [
        "INSERT INTO customers (id, name) VALUES (100, 'Mallory')",
        "UPDATE customers SET name = 'Mallory'",
        "DELETE FROM customers",
        "CREATE TABLE intruder (a INTEGER)",
        "DROP TABLE customers",
      ];
      for (const text of writes) {
        const error = await failure(run(connection, text));
        expect({ text, code: error.code }).toEqual({ text, code: "invalid-query" });
      }
      const count = await rowsOf(
        await run(connection, "SELECT count(*) AS n, min(name) AS first FROM customers"),
      );
      expect(at(count.columns[0]?.data, 0)).toBe(3);
      expect(at(count.columns[1]?.data, 0)).toBe("Ann Okafor");
    });

    it("cancels a slow query, and stays usable", async () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 200);
      const outcome = await stopped(() =>
        connection.run(
          { kind: "sql", text: engine.slowQuery, params: [] },
          { signal: controller.signal, timeoutMs: 60_000 },
        ),
      );
      expect(outcome.code).toBe("query-cancelled");
      expect(outcome.ms).toBeLessThan(engine.stopWithinMs);
      const after = await rowsOf(await run(connection, "SELECT 1 AS one"));
      expect(at(after.columns[0]?.data, 0)).toBe(1);
    });

    it("stops a slow query at its time limit", async () => {
      const outcome = await stopped(() =>
        connection.run(
          { kind: "sql", text: engine.slowQuery, params: [] },
          { signal: signal(), timeoutMs: 250 },
        ),
      );
      expect(outcome.code).toBe("query-timeout");
      expect(outcome.ms).toBeLessThan(engine.stopWithinMs);
      const after = await rowsOf(await run(connection, "SELECT 2 AS two"));
      expect(at(after.columns[0]?.data, 0)).toBe(2);
    });

    it("sets the engine's own time limit a little above the run's, where it has one", async (context) => {
      if (engine.engineLimit === undefined) {
        context.skip();
        return;
      }
      const result = await rowsOf(await run(connection, engine.engineLimit, [], 10_000));
      const limit = Number(at(result.columns[0]?.data, 0));
      expect(limit).toBeGreaterThan(10_000);
      expect(limit).toBeLessThanOrEqual(12_000);
    });

    it("refuses a run whose signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      const error = await failure(
        connection.run(
          { kind: "sql", text: "SELECT 1", params: [] },
          { signal: controller.signal, timeoutMs: 1000 },
        ),
      );
      expect(error.code).toBe("query-cancelled");
    });

    it("releases the connection when reading stops early", async () => {
      for (let i = 0; i < 3; i++) {
        const handle = await run(connection, engine.manyRows(50_000));
        expect(handle.columns).toHaveLength(2);
        for await (const batch of handle.batches) {
          expect(batch.length).toBeGreaterThan(0);
          break;
        }
      }
      // A handle never read at all is released by return() too.
      const unread = await run(connection, engine.manyRows(50_000));
      await unread.batches[Symbol.asyncIterator]().return?.();
      const after = await rowsOf(await run(connection, "SELECT 3 AS three"));
      expect(at(after.columns[0]?.data, 0)).toBe(3);
    });

    it("truncates a long result through collect and stays usable", async () => {
      const result = await collect(await run(connection, engine.manyRows(20_000)), {
        ...limits,
        maxRows: 1000,
      });
      expect(result.rowCount).toBe(1000);
      expect(result.truncated).toBe(true);
      expect(at(result.columns[0]?.data, 999)).toBe(1000);
      const whole = await collect(await run(connection, engine.manyRows(5000)), limits);
      expect(whole.rowCount).toBe(5000);
      expect(whole.truncated).toBe(false);
    });

    it("ends runs in flight when it is closed", async () => {
      const own = await engine.driver.connect(engine.config, engine.context);
      const work = stopped(() =>
        own.run(
          { kind: "sql", text: engine.slowQuery, params: [] },
          { signal: signal(), timeoutMs: 60_000 },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const closing = own.close();
      const outcome = await work;
      expect(outcome.code).toBeOneOf(["query-cancelled", "datasource-unavailable"]);
      expect(outcome.ms).toBeLessThan(300 + engine.stopWithinMs);
      await closing;
      await expect(own.test()).rejects.toBeDefined();
    });

    it("explains connection failures in words a person can act on", async () => {
      for (const failing of engine.failures) {
        const error = await failure(
          (async () => {
            const source = await engine.driver.connect(
              failing.config,
              failing.context ?? engine.context,
            );
            try {
              await source.test();
            } finally {
              await source.close();
            }
          })(),
        ).catch((error: Error) => {
          throw new Error(`${failing.name}: ${error.message}`);
        });
        expect({ name: failing.name, code: error.code }).toEqual({
          name: failing.name,
          code: failing.code,
        });
        expect({ name: failing.name, message: error.message }).toEqual({
          name: failing.name,
          message: expect.stringMatching(failing.message),
        });
        // No secret in any message.
        expect(error.message).not.toMatch(/secret-password/);
      }
    });
  });
}
