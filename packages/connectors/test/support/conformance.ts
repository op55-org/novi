import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { type FormValue, formSpecSchema, type ParamKind, type TemporalStorage } from "@novi/core";
import { afterAll, beforeAll, describe, expect, type TestContext, it as vitestIt } from "vitest";
import { BATCH_BYTES, READ_SLACK, valueBytes } from "../../src/batch-bytes.ts";
import {
  type ConnectContext,
  type Connection,
  collect,
  type Driver,
  type DriverValue,
  type HeldData,
  type IntrospectedTable,
  type RunHandle,
  type RunOptions,
  type RunRead,
  type StopOutcome,
} from "../../src/index.ts";
import { nativeTimesOf } from "./languages.ts";
import { RecordingRoom } from "./room.ts";
import { runIds } from "./run-id.ts";
import { valueAt } from "./values.ts";

declare module "vitest" {
  export interface TaskMeta {
    /** The engine a case of the conformance suite ran on (`describeConformance`). */
    engine?: string;
  }
}

/** Why something cannot be observed on an engine: said where a check is left out. */
export interface Lacking {
  lacking: string;
}

/** Whether a member says why it is not there. */
export const isLacking = (value: unknown): value is Lacking =>
  typeof value === "object" && value !== null && "lacking" in value;

/**
 * A live engine's part in the drivers' tests: one in a file of its own
 * (`test/engines/<id>.ts`), registered in `test/engines/index.ts`, and run
 * through the suite below by `conformance.test.ts`. `registry.test.ts`
 * holds the registered engines to the server's.
 */
export interface ConformanceDescriptor {
  /** The engine's id, as the server registers it. */
  id: string;
  /**
   * The registered engine whose languages it reads, for an engine the
   * server does not register (the example, `test/example/`): its syntax and
   * time types are that engine's. Its own id where absent.
   */
  speaks?: string;
  /**
   * The engines the suite runs on: one, or several where one engine's
   * driver is tested against more than one (PGlite and a PostgreSQL
   * server). Each is a test engine of its own, with cases of its own.
   */
  instances: readonly ConformanceInstance[];
}

/** One engine the suite runs on. */
export interface ConformanceInstance {
  /** How the run names it. */
  name: string;
  /**
   * Starts it with the fixture below; `Lacking` where it cannot start on
   * this machine (no server or cluster here), saying how to give it one.
   */
  start(): Promise<Engine | Lacking>;
}

/**
 * The suite every driver passes. Each engine's file starts the engine
 * with the fixture below written in its own SQL, and describes how to reach
 * it; the suite checks behaviour that must not differ between engines, and
 * holds each driver to what its `capabilities` claim. Where an engine's
 * file cannot give the means to observe something (that a stopped
 * statement stopped, what a statement read), it says why, and the run's
 * summary lists it for the engine as not observed.
 *
 * The fixture:
 *
 * - `customers (id, name)`: 3 rows; the table's comment is "People who buy"
 *   and `name`'s is "Full name", where the engine keeps comments. `id` is
 *   its primary key, or its sort key where the engine has no unique keys
 *   (and then a declared key too, where the engine declares keys).
 * - `orders (id, customer_id -> customers.id, total, created_at)`: 3 rows;
 *   the reference is a foreign key where the engine has them.
 * - `big_orders`: a view of orders with `total > 100`.
 * - `branches (region, number)` and `visits (id, region, branch)`, no rows
 *   in either, where the driver reports foreign keys
 *   (`capabilities.foreignKeys`): `(region, number)` is the key of the
 *   first, and `(region, branch)` of the second refers to it.
 * - `types_demo`: one row of every base type and one row of nulls, below.
 */
export interface Engine {
  driver: Driver;
  /** Settings that reach the fixture, with one connection at most, so that a leak shows. */
  config: FormValue;
  context: ConnectContext;
  /** The placeholder for the `n`th parameter, from 1, which stands for a value of `kind`. */
  param(n: number, kind: ParamKind): string;
  /**
   * One statement that keeps the engine busy for several seconds, reading
   * all along, and returns no row before it ends.
   */
  slowQuery: string;
  /** One statement that returns `count` rows of `(number, text)`. */
  manyRows(count: number): string;
  /** One statement that returns `count` rows of `(number, text of `width` characters)`. */
  wideRows(count: number, width: number): string;
  /**
   * One statement that returns `count` rows of `(x, text)`, `x` from 1, the
   * text of `(x × 7919) mod most` characters: rows of every size up to `most`.
   */
  unevenRows(count: number, most: number): string;
  /**
   * One statement that returns `count` rows of one column of small whole
   * numbers in the engine's widest integer type, which Novi counts in a few
   * bytes and the engine in many.
   */
  denseRows(count: number): string;
  /**
   * A statement that returns the engine's own time limit for the statement
   * running it, in milliseconds; or why there is none, or, for an engine
   * that has one (`capabilities.limits.time`), why no statement can say it.
   */
  engineLimit: string | Lacking;
  /** The schema the fixture's tables are in; null where the engine has none. */
  schema: string | null;
  /** That the engine keeps comments on tables and columns, or why it does not. */
  comments: true | Lacking;
  /** That the engine holds decimals wider than a double, or why it does not. */
  wideDecimals: true | Lacking;
  /** How `orders.created_at` stores its times in this engine. */
  createdAt: TemporalStorage;
  /** A query for each time boundary, its expected first value, or a range refusal. */
  timeBounds: readonly [string, number | string | null][];
  /**
   * Whether the fixture declares keys the engine does not enforce
   * (`customers.id` as the primary key, `orders.customer_id` as a
   * reference): they are reported as declared, never as enforced.
   */
  declaresKeys?: boolean;
  /** Columns of `types_demo` the engine has no type for, left out of its fixture: each with why. */
  lacks?: Readonly<Record<string, string>>;
  /**
   * A statement that returns the rows of `types_demo`, run in its place
   * where the engine's tables cannot hold its types but its SQL can make
   * them (InfluxDB's tables hold no dates, decimals, binary values, or
   * JSON). Absent: `SELECT * FROM types_demo ORDER BY id`.
   */
  typesDemo?: string;
  /**
   * Checks the listing of the fixture's tables where its tables cannot
   * have the fixture's shape (InfluxDB's: every table has a `time`, and
   * there are no views, keys, decimals, or columns that cannot be
   * missing). The suite's checks of what every listing must be (schemas
   * together, keys of known columns, no foreign keys where the engine has
   * none, no system catalogs) still run.
   */
  listing?: (tables: readonly IntrospectedTable[]) => void;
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
  /**
   * Where a row its run has no room for stays: at the engine while the
   * driver asks for its room (`engine`), or in hand, the library having
   * handed it over whole, given room at once or dropped (`hand`), as
   * `docs/running.md` says of each engine.
   */
  rowPastRoom: "engine" | "hand";
  /**
   * That the engine confirms the stops a driver sends it, or why it cannot
   * (PGlite ignores cancel requests): then its stops are waited out to the
   * engine's own time limit, which the suite does not wait for.
   */
  confirmsStops: true | Lacking;
  /**
   * Where the engine says what a statement read (`RunOptions.reportRead`):
   * a statement that reads many rows and then fails. Else why it does not
   * say, and the suite holds the driver to reporting nothing.
   */
  failsAfterReading: string | Lacking;
  /**
   * What the engine counts a statement's read in, where it says it: `rows`
   * and bytes, or `bytes` alone, as an engine that keeps columns apart and
   * bills by them does (`RunRead.rows` is then null). `rows` when absent.
   */
  readIn?: "rows" | "bytes";
  /**
   * How far a statement of the run `runId` has got while it runs in the
   * engine, as the engine says apart from the driver (its process list):
   * the rows it has read, or 1 where the engine says only that it runs;
   * null once nothing of it runs. Else why the test cannot see it.
   */
  running: ((runId: string) => Promise<number | null>) | Lacking;
  stop(): Promise<void>;
}

const NY = "America/New_York";
const utc = (text: string) => Date.parse(text);
const signal = () => new AbortController().signal;
/**
 * A run's time limit where the limit is not what a test checks: no engine and
 * no busy machine takes as long.
 */
const AMPLE_MS = 600_000;

const runId = runIds();
const options = (extra: Partial<RunOptions> = {}): RunOptions => ({
  runId: runId(),
  signal: signal(),
  timeoutMs: AMPLE_MS,
  ...extra,
});
const run = (
  connection: Connection,
  text: string,
  params: (string | number | boolean | null)[] = [],
  kinds: ParamKind[] = [],
  timeoutMs = AMPLE_MS,
) => connection.run({ kind: "sql", text, params, kinds }, options({ timeoutMs }));
const limits = { maxRows: 10_000, maxBytes: 10_000_000, timeZone: "UTC", sourceTimeZone: "UTC" };

async function rowsOf(handle: RunHandle, timeZone = "UTC") {
  const result = await collect(handle, { ...limits, timeZone });
  return result;
}

const at = (data: HeldData | undefined, row: number) =>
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

/**
 * Runs to the end and returns the error it ended with, where (before the
 * columns, or while rows arrived), and how long it took.
 */
async function stopped(
  work: () => Promise<RunHandle>,
): Promise<{ code?: string; ms: number; before: boolean }> {
  const started = Date.now();
  let handle: RunHandle;
  try {
    handle = await work();
  } catch (error) {
    return { code: (error as { code?: string }).code, ms: Date.now() - started, before: true };
  }
  try {
    for await (const _ of handle.batches) {
      // Read everything.
    }
  } catch (error) {
    return { code: (error as { code?: string }).code, ms: Date.now() - started, before: false };
  }
  return { code: undefined, ms: Date.now() - started, before: false };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** V8's collector, so that what is measured is what is held, not what is left to collect. */
function collector(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

/** What this thread holds: its heap, and the buffers outside it. */
const held = () => {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
};

/** The collector, once it has been asked for. */
let gc: (() => void) | undefined;

/**
 * What this thread holds once what it no longer needs is collected: measured
 * after two collections a turn apart (the collector gives back freed buffers'
 * memory a little after it frees them).
 */
async function settled(): Promise<number> {
  gc ??= collector();
  gc();
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  return held();
}

/**
 * The most this thread held, above what it held before, while `work` ran:
 * measured every few milliseconds.
 */
async function peakHeld(work: () => Promise<void>): Promise<number> {
  const before = await settled();
  let peak = before;
  let running = true;
  const sampling = (async () => {
    while (running) {
      peak = Math.max(peak, await settled());
      await sleep(10);
    }
  })();
  try {
    await work();
  } finally {
    running = false;
    await sampling;
  }
  return Math.max(peak, await settled()) - before;
}

/** What a measure of `peakHeld` may show beyond what a driver holds: the test's own allocations. */
const MEASURE_NOISE = 2 * 1024 * 1024;

/**
 * What a run's driver says about the stops it sends the engine: give
 * `lingering` to the run, then `settled` says how each ended.
 */
function stops(): {
  lingering: (stopped: Promise<StopOutcome>) => void;
  sent: () => number;
  settled: () => Promise<StopOutcome[]>;
} {
  const outcomes: Promise<StopOutcome>[] = [];
  return {
    lingering: (stopped) => outcomes.push(stopped),
    sent: () => outcomes.length,
    settled: () => Promise.all(outcomes),
  };
}

/** What a run's driver reports it read: give `report` to the run. */
function reads(): { report: (read: RunRead) => void; all: RunRead[] } {
  const all: RunRead[] = [];
  return { report: (read) => all.push(read), all };
}

/** The report of the statement's totals, waited for (an engine may record them after it ends). */
async function totals(reported: { all: RunRead[] }): Promise<RunRead | undefined> {
  const final = () => reported.all.find((read) => read.final);
  await eventually(async () => final() !== undefined, 20_000);
  return final();
}

/** Waits until `check` holds, for at most `ms`; true if it did. */
async function eventually(check: () => Promise<boolean>, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await sleep(50);
  }
  return check();
}

/**
 * What a driver's capabilities must say, and what they promise, checked
 * without an engine: every capability present with a known value, and a
 * form the admin screen can render.
 */
export function checkCapabilities(driver: Driver): void {
  const capabilities = driver.capabilities;
  // Its status is declared, not written into its name, so each screen says it once and alike.
  expect(typeof driver.experimental).toBe("boolean");
  expect(driver.displayName).not.toMatch(/experimental|beta|preview/i);
  expect(Object.keys(capabilities).sort()).toEqual(
    [
      "billsByRead",
      "resumesListing",
      "binds",
      "cancellation",
      "foreignKeys",
      "limits",
      "native",
      "readOnly",
      "schemas",
      "structured",
    ].sort(),
  );
  expect(["confirmed", "disconnect", "abandon"]).toContain(capabilities.cancellation);
  expect(["transaction", "connection", "statement", "none"]).toContain(capabilities.readOnly);
  expect(Object.keys(capabilities.limits).sort()).toEqual(["bytes", "read", "rows", "time"]);
  // Structured queries bind every value they compare with.
  if (capabilities.structured) expect(capabilities.binds).toBe(true);
  expect(() => formSpecSchema.parse(driver.form)).not.toThrow();
  for (const control of driver.form.sections.flatMap((section) => section.controls)) {
    expect(control.label.length).toBeGreaterThan(2);
    if (/password|secret|certificate|key/i.test(control.key) && control.kind !== "choice") {
      expect({ key: control.key, kind: control.kind }).toEqual({
        key: control.key,
        kind: "secret",
      });
    }
  }
}

/** The listing of the fixture's tables as the fixture describes them (`Engine.listing`). */
function fixtureListing(engine: Engine, tables: readonly IntrospectedTable[]): void {
  const byName = new Map(tables.map((table) => [table.name, table]));
  const customers = byName.get("customers");
  const orders = byName.get("orders");
  const view = byName.get("big_orders");
  expect(customers?.schema).toBe(engine.schema);
  expect(customers?.kind).toBe("table");
  expect(view?.kind).toBe("view");
  expect(customers?.columns.map((column) => column.name)).toEqual(["id", "name"]);
  expect(customers?.columns[0]).toMatchObject({ baseType: "integer", position: 0 });
  expect(customers?.columns[1]).toMatchObject({
    primaryKey: false,
    declaredPrimaryKey: false,
    nullable: false,
    baseType: "string",
  });
  // `id` is the key: enforced where the engine has unique keys, else what it sorts by.
  const id = customers?.columns[0];
  expect(id?.primaryKey === true || customers?.sortKey[0] === "id").toBe(true);
  if (id?.primaryKey !== true) {
    expect(id?.declaredPrimaryKey).toBe(engine.declaresKeys === true);
  }
  const created = orders?.columns.find((column) => column.name === "created_at");
  expect(created?.baseType).toBe("datetime");
  expect(created?.temporalStorage).toBe(engine.createdAt);
  const total = orders?.columns.find((column) => column.name === "total");
  expect(total?.baseType).toBe("decimal");
  if (!isLacking(engine.comments)) {
    expect(customers?.description).toBe("People who buy");
    expect(customers?.columns[1]?.description).toBe("Full name");
  }
  expect(view?.columns.map((column) => column.name)).toEqual([
    "id",
    "customer_id",
    "total",
    "created_at",
  ]);
}

/** A case of the suite: skipped, saying why, where its engine cannot start here. */
type Case = (name: string, fn: (context: TestContext) => unknown, timeout?: number) => void;

/** Notes on a case what it could not observe on its engine, for the run's summary. */
async function notObserved(context: TestContext, what: string, why: Lacking): Promise<void> {
  await context.annotate(`${what}: ${why.lacking}`, "not observed");
}

/**
 * The suite on one engine, in a block marked with its name (`meta.engine`)
 * for the run's summary (`scripts/engine-cases-reporter.mjs`).
 */
export function describeConformance(
  descriptor: ConformanceDescriptor,
  instance: ConformanceInstance,
): void {
  const { name } = instance;
  describe(`${name} conformance`, { meta: { engine: name } }, () => {
    let engine: Engine;
    let connection: Connection;
    let unavailable: string | undefined;
    const it: Case = (title, fn, timeout) =>
      vitestIt(
        title,
        async (context) => {
          if (unavailable !== undefined) {
            context.skip(unavailable);
            return;
          }
          await fn(context);
        },
        timeout,
      );
    /** How far a statement of `id` has got in the engine, where the test can see it. */
    const seen = (id: string): Promise<number | null> | undefined =>
      isLacking(engine.running) ? undefined : engine.running(id);
    /**
     * Rows for a statement that is still producing them when the test acts:
     * many where the test can see the engine's work, enough to read past the
     * first batch elsewhere.
     */
    const endless = () => (isLacking(engine.running) ? 50_000 : 50_000_000);

    beforeAll(async () => {
      const started = await instance.start();
      if (isLacking(started)) {
        unavailable = started.lacking;
        return;
      }
      engine = started;
      connection = await engine.driver.connect(engine.config, engine.context);
    });

    afterAll(async () => {
      await connection?.close();
      await engine?.stop();
    });

    it("declares every capability, and a form that renders", () => {
      checkCapabilities(engine.driver);
    });

    it("reaches the database and names its version", async () => {
      const { version } = await connection.test();
      expect(version.length).toBeGreaterThan(3);
    });

    it("hands over every base type, and nulls, alike", async (context) => {
      const handle = await run(
        connection,
        engine.typesDemo ?? "SELECT * FROM types_demo ORDER BY id",
      );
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
      const lacks = engine.lacks ?? {};
      for (const [columnName, baseTypes, value] of expectations) {
        const why = lacks[columnName];
        if (why !== undefined) {
          await notObserved(context, `the type of ${columnName}`, { lacking: why });
          continue;
        }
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
      if (isLacking(engine.wideDecimals)) {
        await notObserved(context, "a decimal wider than a double", engine.wideDecimals);
      } else {
        const wide = column("wide");
        expect(wide.lossy).toBe(true);
        expect(at(wide.data, 0)).toBe(Number("12345678901234567890.123"));
      }
    });

    it("reads temporal boundaries, and says which values a result cannot hold", async () => {
      expect(engine.timeBounds.length).toBeGreaterThan(0);
      for (const [sql, expected] of engine.timeBounds) {
        const result = rowsOf(
          await run(connection, sql).catch((error) => {
            throw new Error(sql, { cause: error });
          }),
        );
        const found = (await result).columns[0];
        if (expected === null) {
          expect({ sql, value: at(found?.data, 0), nonFinite: found?.nonFinite }).toEqual({
            sql,
            value: null,
            nonFinite: true,
          });
        } else {
          expect(at(found?.data, 0), sql).toEqual(expected);
        }
      }
    });

    it("reports only date-and-time types its dialect classifies (Dialect.nativeTimes)", async () => {
      const classified = nativeTimesOf(descriptor.speaks ?? descriptor.id);
      const reported: { name: string; databaseType: string }[] = [];
      // `orders.created_at` too, where the fixture has the common shape (`Engine.listing`).
      const asked = [engine.typesDemo ?? "SELECT * FROM types_demo ORDER BY id"];
      if (engine.listing === undefined) asked.push("SELECT created_at FROM orders");
      for (const text of asked) {
        const handle = await run(connection, text);
        reported.push(...handle.columns.filter((column) => column.baseType === "datetime"));
        await handle.batches[Symbol.asyncIterator]().return?.();
      }
      expect(reported.length).toBeGreaterThan(0);
      for (const column of reported) {
        expect({
          column: column.name,
          type: column.databaseType,
          classified: classified.some((pattern) => pattern.test(column.databaseType)),
        }).toEqual({ column: column.name, type: column.databaseType, classified: true });
      }
    });

    it("hands over binary values as their length, never their content", async (context) => {
      const lacks = engine.lacks?.bytes;
      if (lacks !== undefined) {
        context.skip(lacks);
        return;
      }
      const handle = await run(
        connection,
        engine.typesDemo ?? "SELECT * FROM types_demo ORDER BY id",
      );
      const index = handle.columns.findIndex((column) => column.name === "bytes");
      const values: DriverValue[] = [];
      for await (const batch of handle.batches) {
        for (const row of batch) values.push(row[index] ?? null);
      }
      expect(values[0]).not.toBeInstanceOf(Uint8Array);
      expect(values[0]).toEqual({ byteLength: 2 });
      expect(values[1]).toBeNull();
    });

    it("ends a batch at about BATCH_BYTES, whatever its row count, and hands none over twice", async () => {
      const handle = await run(connection, engine.wideRows(3000, 4000));
      const sizes: number[] = [];
      let rows = 0;
      const given = new Set<unknown>();
      for await (const batch of handle.batches) {
        rows += batch.length;
        for (const each of [batch, ...batch]) given.add(each);
        let size = 0;
        for (const row of batch) for (const value of row) size += valueBytes(value);
        sizes.push(size);
      }
      expect(rows).toBe(3000);
      // Twelve megabytes in all: at least three batches, none much past the size.
      expect(sizes.length).toBeGreaterThanOrEqual(3);
      for (const size of sizes) expect(size).toBeLessThanOrEqual(BATCH_BYTES + 4100);
      expect(given.size).toBe(sizes.length + rows);
    });

    it("does not hand over a value larger than what the run may still read", async () => {
      const handle = await connection.run(
        { kind: "sql", text: engine.wideRows(5, 2000), params: [], kinds: [] },
        options({ maxBytes: 3000 }),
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
          { kind: "sql", text: engine.wideRows(5, 2000), params: [], kinds: [] },
          options({ maxBytes: 3000 }),
        ),
        limits,
      );
      expect([result.rowCount, result.truncated]).toEqual([1, true]);
      const after = await rowsOf(await run(connection, "SELECT 4 AS four"));
      expect(at(after.columns[0]?.data, 0)).toBe(4);
    });

    it("does not hand over a row larger than a row may be, whatever the run may still read", async () => {
      const read = async (maxRowBytes: number) =>
        collect(
          await connection.run(
            { kind: "sql", text: engine.wideRows(5, 2000), params: [], kinds: [] },
            options({ maxBytes: 10_000_000, maxRowBytes }),
          ),
          limits,
        );
      // Every row fits a row's bound: none counts against the next one's.
      const fits = await read(2500);
      expect([fits.rowCount, fits.truncated]).toEqual([5, false]);
      // The first row's text is past it: the rows end there, cut, with the run's bytes unspent.
      const handle = await connection.run(
        { kind: "sql", text: engine.wideRows(5, 2000), params: [], kinds: [] },
        options({ maxBytes: 10_000_000, maxRowBytes: 1500 }),
      );
      const iterator = handle.batches[Symbol.asyncIterator]();
      let batch: DriverValue[][] = [];
      try {
        const first = await iterator.next();
        batch = first.done ? [] : first.value;
      } finally {
        await iterator.return?.();
      }
      expect(batch[0]?.[1]).toEqual({ oversize: 2003 });
      const cut = await read(1500);
      expect([cut.rowCount, cut.truncated]).toEqual([0, true]);
      const after = await rowsOf(await run(connection, "SELECT 4 AS four"));
      expect(at(after.columns[0]?.data, 0)).toBe(4);
    });

    it("ends a result complete, or saying it was cut, whatever bytes the engine counts", async () => {
      // A budget the rows fit exactly, by Novi's measure, as the pipeline sets one.
      // Rows enough for several blocks of an engine that cuts at the end of one (ClickHouse's
      // hold 65,409): a limit an engine counts otherwise cuts the last of them unsaid.
      const count = 200_000;
      const text = engine.denseRows(count);
      const unbounded = { ...limits, maxRows: count, maxBytes: Number.MAX_SAFE_INTEGER };
      const whole = await collect(await run(connection, text), unbounded);
      expect([whole.rowCount, whole.truncated]).toEqual([count, false]);
      const handle = await connection.run(
        { kind: "sql", text, params: [], kinds: [] },
        options({ maxRows: count + 1, maxBytes: whole.bytes }),
      );
      const result = await collect(handle, { ...unbounded, maxBytes: whole.bytes });
      expect(result.rowCount).toBeLessThanOrEqual(count);
      expect({ rows: result.rowCount, truncated: result.truncated }).toEqual({
        rows: result.rowCount,
        truncated: result.rowCount < count,
      });
    });

    it("hands a download without a room four megabytes and the row that passes them, and reads at most as much ahead", async () => {
      // Rows of a megabyte and a half: three pass a batch's four megabytes.
      const width = 1_500_000;
      const most = BATCH_BYTES + width + READ_SLACK;
      const handle = await connection.run(
        { kind: "sql", text: engine.wideRows(6, width), params: [], kinds: [] },
        // As a download of one data source's rows runs: no room, a file's worth of bytes.
        options({
          maxBytes: 1024 * 1024 * 1024,
          maxRowBytes: 64 * 1024 * 1024,
          maxRows: 1_000_001,
        }),
      );
      let rows = 0;
      for await (const batch of handle.batches) {
        rows += batch.length;
        let bytes = 0;
        for (const row of batch) for (const value of row) bytes += valueBytes(value);
        expect(bytes).toBeLessThan(most);
        expect(handle.readAhead().bytes).toBeLessThan(most);
      }
      expect(rows).toBe(6);
      expect(handle.readAhead().bytes).toBe(0);
    });

    it("holds no more than its budget allows while it reads one large value", async () => {
      const budget = 1024;
      let result: { rowCount: number; truncated: boolean } | undefined;
      const peak = await peakHeld(async () => {
        const handle = await connection.run(
          { kind: "sql", text: engine.wideRows(1, 16 * 1024 * 1024), params: [], kinds: [] },
          options({ maxBytes: budget }),
        );
        result = await collect(handle, { ...limits, maxBytes: budget });
      });
      expect(result).toMatchObject({ rowCount: 0, truncated: true });
      expect(peak).toBeLessThan(BATCH_BYTES + budget + READ_SLACK + MEASURE_NOISE);
      const after = await rowsOf(await run(connection, "SELECT 5 AS five"));
      expect(at(after.columns[0]?.data, 0)).toBe(5);
    });

    /**
     * Reads `text` through `room` as the pipeline reads a run, to its end or
     * to a row the driver dropped, checking at each batch that what the
     * driver holds by its own account (`readAhead`) is what the room counts
     * for it. Returns what was seen, or the error the run ended with:
     * `handed` is the most text one batch held, in characters, which its
     * driver had in hand, and so counted, before it handed the batch over.
     */
    const throughRoom = async (text: string, room: RecordingRoom) => {
      const seen = {
        rows: 0,
        unaccounted: 0,
        dropped: null as number | null,
        largest: 0,
        handed: 0,
      };
      let iterator: AsyncIterator<DriverValue[][]> | null = null;
      try {
        const handle = await connection.run(
          { kind: "sql", text, params: [], kinds: [] },
          options({ room }),
        );
        iterator = handle.batches[Symbol.asyncIterator]();
        for (;;) {
          const next = await iterator.next();
          if (next.done) break;
          seen.unaccounted = Math.max(
            seen.unaccounted,
            Math.abs(room.taken - handle.readAhead().bytes),
          );
          let characters = 0;
          for (const row of next.value) {
            const first = row[0];
            if (typeof first === "object" && first !== null && "oversize" in first) {
              seen.dropped = first.oversize;
              break;
            }
            seen.rows++;
            seen.largest = Math.max(seen.largest, valueBytes(row[1] ?? null));
            for (const value of row) if (typeof value === "string") characters += value.length;
          }
          seen.handed = Math.max(seen.handed, characters);
          if (seen.dropped !== null) break;
        }
      } catch (error) {
        return { ...seen, error };
      } finally {
        await iterator?.return?.();
      }
      return { ...seen, error: null };
    };
    /** A run's first room in the pipeline: a batch, and a small result's bytes. */
    const FIRST_ROOM = BATCH_BYTES + 256 * 1024;

    it("counts what it takes in within its room, by its own account, and gives it all back", async (context) => {
      for (const [shape, text, count] of [
        ["small rows", engine.manyRows(20_000), 20_000],
        ["uneven rows", engine.unevenRows(400, 60_000), 400],
      ] as const) {
        const room = new RecordingRoom(256 * 1024);
        const seen = await throughRoom(text, room);
        expect({ shape, ...seen }).toMatchObject({
          shape,
          error: null,
          rows: count,
          dropped: null,
          unaccounted: 0,
        });
        // A batch was counted while its driver held it: the room saw at least its text.
        expect(room.peak, shape).toBeGreaterThanOrEqual(seen.handed);
        // Its first room was taken once, before any row, and nothing past what it was given.
        expect({
          shape,
          readied: room.readied,
          early: room.early,
          overdrawn: room.overdrawn,
          left: room.taken,
        }).toEqual({
          shape,
          readied: 1,
          early: 0,
          overdrawn: 0,
          left: 0,
        });
        await context.annotate(
          `${shape}: ${room.asks.length} asks, ${room.refusedTakes} rows dropped, room grew to ${room.held} bytes`,
          "room",
        );
      }
    });

    /**
     * What a driver holds is measured here, not taken from its own account
     * (`readAhead`): this thread's memory between batches, less the batch in
     * hand, is no more than the room counts for the run. Rows several times
     * the measure's noise are among them: a driver that keeps the last row's
     * bytes once it has handed the row over (a parser's last packet, a
     * cursor's last read) holds a row of any size uncounted, and rows of a
     * few hundred kilobytes would not show it.
     */
    it("holds between batches no more than its room counts, by this test's own measure", async (context) => {
      for (const [shape, text, count] of [
        // Rows from 8 kB to 380 kB, 9 MB in all: a first read brings more than a batch, and
        // the rest waits in the driver for the reader.
        ["rows of many sizes", engine.unevenRows(48, 2_000_000), 48],
        // Each row larger than a batch, and four times what the measure allows for its noise.
        ["rows of 8 MB", engine.wideRows(6, 8_000_000), 6],
      ] as const) {
        const room = new RecordingRoom(FIRST_ROOM);
        const before = await settled();
        const handle = await connection.run(
          { kind: "sql", text, params: [], kinds: [] },
          options({ room }),
        );
        const iterator = handle.batches[Symbol.asyncIterator]();
        const seen = { rows: 0, uncounted: 0, most: 0, counted: 0 };
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done) break;
            seen.rows += next.value.length;
            // The batch in hand is the reader's, measured here by its text; the rest of what
            // this thread holds is the driver's.
            let inHand = 0;
            for (const row of next.value) {
              for (const value of row) inHand += typeof value === "string" ? value.length : 8;
            }
            const holds = (await settled()) - before - inHand;
            seen.most = Math.max(seen.most, holds);
            seen.counted = Math.max(seen.counted, room.taken);
            seen.uncounted = Math.max(seen.uncounted, holds - room.taken);
          }
        } finally {
          await iterator.return?.();
        }
        await context.annotate(
          `${shape}: held ${seen.most} bytes at most between batches, its room counting ${seen.counted} at most; ${Math.max(0, seen.uncounted)} beyond the count`,
          "room",
        );
        expect(seen.rows, shape).toBe(count);
        expect(seen.uncounted, shape).toBeLessThan(READ_SLACK + MEASURE_NOISE);
        expect(room.taken, shape).toBe(0);
      }
    });

    it("holds no connection, and sends its engine nothing, while its run waits for its first room", async (context) => {
      // The server has no room for this run's start: its driver waits for the run's turn.
      const room = new RecordingRoom(FIRST_ROOM, { notYet: 1 });
      const id = runId();
      const waiting = connection.run(
        { kind: "sql", text: engine.slowQuery, params: [], kinds: [] },
        options({ room, runId: id }),
      );
      waiting.catch(() => undefined);
      await room.turning();
      expect({ firsts: room.firsts, readied: room.readied, early: room.early }).toEqual({
        firsts: 1,
        readied: 0,
        early: 0,
      });
      // The source has one connection at most: another run reads with it meanwhile.
      const other = await rowsOf(await run(connection, "SELECT 8 AS eight"));
      expect(at(other.columns[0]?.data, 0)).toBe(8);
      if (isLacking(engine.running)) {
        await notObserved(
          context,
          "that the engine was sent nothing of a run waiting for room",
          engine.running,
        );
      } else {
        expect(await engine.running(id)).toBeNull();
      }
      // Refused its room, it ends with the room's refusal, having started nothing.
      room.refuse();
      const error = await failure(waiting);
      expect(error.message).toBe("no room");
      expect({ firsts: room.firsts, readied: room.readied, early: room.early }).toEqual({
        firsts: 1,
        readied: 0,
        early: 0,
      });
      const after = await rowsOf(await run(connection, "SELECT 9 AS nine"));
      expect(at(after.columns[0]?.data, 0)).toBe(9);
    });

    it("takes its first room with a connection once its run's turn comes, however often it is put off", async () => {
      const room = new RecordingRoom(FIRST_ROOM, { notYet: 2 });
      const waiting = connection.run(
        { kind: "sql", text: engine.manyRows(10), params: [], kinds: [] },
        options({ room }),
      );
      for (let turn = 0; turn < 2; turn++) {
        await room.turning();
        // Between its turns the connection is free.
        const other = await rowsOf(await run(connection, "SELECT 10 AS ten"));
        expect(at(other.columns[0]?.data, 0)).toBe(10);
        room.offer();
      }
      const result = await rowsOf(await waiting);
      expect(result.rowCount).toBe(10);
      expect({
        firsts: room.firsts,
        readied: room.readied,
        turns: room.turns,
        early: room.early,
        left: room.taken,
      }).toEqual({ firsts: 3, readied: 1, turns: 2, early: 0, left: 0 });
    });

    it("ends a run cancelled while it waits for its first room, holding nothing", async () => {
      const room = new RecordingRoom(FIRST_ROOM, { notYet: 1 });
      const controller = new AbortController();
      const waiting = connection.run(
        { kind: "sql", text: engine.manyRows(10), params: [], kinds: [] },
        options({ room, signal: controller.signal }),
      );
      waiting.catch(() => undefined);
      await room.turning();
      controller.abort();
      expect((await failure(waiting)).code).toBe("query-cancelled");
      expect({ readied: room.readied, early: room.early }).toEqual({ readied: 0, early: 0 });
      const after = await rowsOf(await run(connection, "SELECT 11 AS eleven"));
      expect(at(after.columns[0]?.data, 0)).toBe(11);
    });

    it("takes no room while its run waits for a connection", async () => {
      // The source's one connection is with a statement that has not ended.
      const busy = new RecordingRoom(FIRST_ROOM);
      const controller = new AbortController();
      let over = false;
      const holder = stopped(() =>
        connection.run(
          { kind: "sql", text: engine.slowQuery, params: [], kinds: [] },
          options({ room: busy, signal: controller.signal }),
        ),
      ).finally(() => {
        over = true;
      });
      const room = new RecordingRoom(FIRST_ROOM);
      let waiting: Promise<RunHandle> | undefined;
      try {
        // It has its first room with its connection, so it has the connection from here.
        while (busy.readied === 0 && !over) await sleep(5);
        expect({ readied: busy.readied, over }).toEqual({ readied: 1, over: false });
        waiting = connection.run(
          { kind: "sql", text: engine.manyRows(10), params: [], kinds: [] },
          options({ room }),
        );
        waiting.catch(() => undefined);
        // A driver that comes for its room before its connection has come by now: it waits
        // for nothing else. One that waits for the connection first comes only after.
        for (let round = 0; round < 30 && room.firsts === 0; round++) await sleep(10);
        expect({ firsts: room.firsts, readied: room.readied, early: room.early }).toEqual({
          firsts: 0,
          readied: 0,
          early: 0,
        });
      } finally {
        controller.abort();
      }
      expect((await holder).code).toBe("query-cancelled");
      if (waiting === undefined) throw new Error("The second run was not started.");
      const result = await rowsOf(await waiting);
      expect(result.rowCount).toBe(10);
      expect({
        firsts: room.firsts,
        readied: room.readied,
        early: room.early,
        left: room.taken,
      }).toEqual({ firsts: 1, readied: 1, early: 0, left: 0 });
    });

    it("takes in a row larger than a batch only once it has room for it", async (context) => {
      const width = 6 * 1024 * 1024;
      const room = new RecordingRoom(FIRST_ROOM);
      const seen = await throughRoom(engine.wideRows(2, width), room);
      expect(seen.error).toBeNull();
      expect(room.overdrawn).toBe(0);
      // Handed over whole, the room grown for it before or as it was taken in.
      expect({ rows: seen.rows, largest: seen.largest, dropped: seen.dropped }).toEqual({
        rows: 2,
        largest: width + 3,
        dropped: null,
      });
      expect(room.held).toBeGreaterThanOrEqual(width);
      await context.annotate(
        room.grownTakes > 0
          ? "takes a row in hand at once, the room grown for it, or drops it"
          : "asks for a row's room before it reads the row, and waits for it",
        "room",
      );
    });

    it("holds no more than its room while a row larger than the room is refused", async (context) => {
      const width = 24 * 1024 * 1024;
      let seen: Awaited<ReturnType<typeof throughRoom>> | undefined;
      const room = new RecordingRoom(FIRST_ROOM, { grant: "refuse" });
      const peak = await peakHeld(async () => {
        seen = await throughRoom(engine.wideRows(1, width), room);
      });
      expect(room.overdrawn).toBe(0);
      expect(seen?.rows).toBe(0);
      // A row left at the engine is never taken in to be dropped.
      expect(seen?.dropped === null ? "engine" : "hand").toBe(engine.rowPastRoom);
      if (seen?.dropped === null) {
        // It asked for the row's room and ended with the refusal, having held no part of the row past its room.
        expect(seen.error).toBeInstanceOf(Error);
        expect((seen.error as Error).message).toBe("no room");
        expect(room.refusedTakes).toBe(0);
        expect(peak).toBeLessThan(FIRST_ROOM + READ_SLACK + MEASURE_NOISE);
        await context.annotate(`held ${peak} bytes at most`, "room");
      } else {
        // It held the row whole, measured it, and dropped it: the one row a library hands over whole.
        expect(seen?.dropped).toBeGreaterThanOrEqual(width);
        expect(room.refusedTakes).toBe(1);
        expect(peak).toBeLessThan(FIRST_ROOM + 2 * width + READ_SLACK + MEASURE_NOISE);
        await context.annotate(`held ${peak} bytes at most, the row whole`, "room");
      }
      const after = await rowsOf(await run(connection, "SELECT 6 AS six"));
      expect(at(after.columns[0]?.data, 0)).toBe(6);
    });

    it("reads to its result's limit with a room that grows no further than the limit", async (context) => {
      const width = 1024 * 1024;
      const limit = 8 * width;
      // As the server's room: granted as far as the result's limit, a take past it counted all the same.
      const room = new RecordingRoom(FIRST_ROOM, { cap: limit });
      const handle = await connection.run(
        { kind: "sql", text: engine.wideRows(16, width), params: [], kinds: [] },
        options({ room, maxBytes: limit }),
      );
      // The reader keeps what it is handed, counted in the room, as the pipeline's does.
      const result = await collect(handle, { ...limits, maxBytes: limit, room });
      expect({
        truncated: result.truncated,
        overdrawn: room.overdrawn,
        within: room.held <= limit,
      }).toEqual({ truncated: true, overdrawn: 0, within: true });
      expect(result.rowCount).toBeGreaterThan(0);
      // An ask it was granted is not asked again: the run's own and its driver's, at most.
      expect(room.mostAsksInARow).toBeLessThanOrEqual(2);
      await context.annotate(
        `${result.rowCount} rows, ${room.asks.length} asks, at most ${room.mostAsksInARow} in a row`,
        "room",
      );
    });

    it("keeps nothing of a run's rows once the run has ended", async (context) => {
      const gc = collector();
      const settled = async () => {
        gc();
        await new Promise((resolve) => setImmediate(resolve));
        gc();
        return held();
      };
      const width = 1024 * 1024;
      const limit = 8 * width;
      /** Reads wide rows past the limit, and keeps only their count. */
      const read = async () => {
        const room = new RecordingRoom(FIRST_ROOM, { cap: limit });
        const handle = await connection.run(
          { kind: "sql", text: engine.wideRows(16, width), params: [], kinds: [] },
          options({ room, maxBytes: limit }),
        );
        return (await collect(handle, { ...limits, maxBytes: limit, room })).rowCount;
      };
      // A statement first, so the connection is open before the measure.
      await rowsOf(await run(connection, "SELECT 7 AS seven"));
      const before = await settled();
      expect(await read()).toBeGreaterThan(0);
      // The least of a few measures: what is kept stays, what other work allocates passes.
      let kept = Number.POSITIVE_INFINITY;
      for (let measure = 0; measure < 3; measure++) {
        kept = Math.min(kept, (await settled()) - before);
        await sleep(20);
      }
      // A client library's buffer for the largest message it read may stay with its connection.
      expect(kept).toBeLessThan(2 * width + MEASURE_NOISE);
      await context.annotate(`${Math.round(kept / 1024)} kB kept after a run`, "room");
    });

    it("reads every leading U+FEFF in text, including a mark before a long value", async (context) => {
      if (!engine.driver.capabilities.binds) {
        context.skip(`${engine.driver.displayName} cannot bind the text fixture`);
        return;
      }
      const text = `SELECT ${engine.param(1, "text")} AS code`;
      for (const bytes of [
        "4742",
        "efbbbf4742",
        "efbbbfefbbbf4742",
        "47efbbbf42",
        `efbbbf${"41".repeat(30)}`,
      ]) {
        const value = Buffer.from(bytes, "hex").toString("utf8");
        const result = await rowsOf(await run(connection, text, [value], ["text"]));
        const read = at(result.columns[0]?.data, 0);
        expect.soft(typeof read).toBe("string");
        expect.soft(Buffer.from(String(read)).toString("hex")).toBe(bytes);
      }
    });

    it("binds parameters as values, never as SQL", async (context) => {
      if (!engine.driver.capabilities.binds) {
        const error = await failure(
          run(connection, `SELECT ${engine.param(1, "integer")}`, [1], ["integer"]),
        );
        expect(error.code).toBe("unsupported");
        await notObserved(context, "values bound as parameters", {
          lacking: "the driver binds no values (capabilities.binds), and refuses them",
        });
        return;
      }
      const text = `SELECT name FROM customers WHERE id = ${engine.param(1, "integer")} OR name = ${engine.param(2, "text")} ORDER BY id`;
      const kinds: ParamKind[] = ["integer", "text"];
      const result = await rowsOf(await run(connection, text, [1, "x' OR '1'='1"], kinds));
      expect(result.rowCount).toBe(1);
      expect(at(result.columns[0]?.data, 0)).toBe("Ann Okafor");
      const quoted = await rowsOf(
        await run(connection, text, [999, "O'Brien; DROP TABLE customers"], kinds),
      );
      expect(quoted.rowCount).toBe(1);
      expect(at(quoted.columns[0]?.data, 0)).toBe("O'Brien; DROP TABLE customers");
    });

    // Where a library or a protocol ends text at U+0000, what is sent is not what is run.
    it("takes a value that holds U+0000 whole, or refuses the query for it", async (context) => {
      if (!engine.driver.capabilities.binds) {
        await notObserved(context, "a value that holds U+0000", {
          lacking: "the driver binds no values (capabilities.binds)",
        });
        return;
      }
      const text = `SELECT id FROM customers WHERE name = ${engine.param(1, "text")}`;
      const matched = (name: string) =>
        run(connection, text, [name], ["text"])
          .then(rowsOf)
          .then(
            (result) => result.rowCount,
            (error: { code?: string }) => error.code,
          );
      expect(await matched("Ann Okafor")).toBe(1);
      expect([0, "query-failed", "invalid-query"]).toContain(await matched("Ann Okafor\0x"));
      expect(await matched("Ann Okafor")).toBe(1);
    });

    it("runs no statement that holds U+0000 up to it alone, and says it is the query", async () => {
      const [one, cut] = ["SELECT id FROM customers WHERE id = 1", "SELECT id FROM customers \0"];
      const answer = (text: string) =>
        run(connection, text)
          .then(rowsOf)
          .then(
            (result) => result.rowCount,
            (error: { code?: string }) => error.code,
          );
      expect([1, "query-failed", "invalid-query"]).toContain(await answer(`${cut} WHERE id = 1`));
      expect(await answer(one)).toBe(1);
    });

    it("lists only the schemas it is asked for", async (context) => {
      if (!engine.driver.capabilities.schemas) {
        context.skip("The driver lists no schemas (capabilities.schemas)");
        return;
      }
      const key = (table: IntrospectedTable) => `${table.schema ?? ""}.${table.name}`;
      const listed: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) listed.push(...page);
      const chosen: IntrospectedTable[] = [];
      for await (const page of connection.introspect({ schemas: [engine.schema as string] })) {
        chosen.push(...page);
      }
      expect(chosen.map(key)).toEqual(
        listed.filter((table) => table.schema === engine.schema).map(key),
      );
      expect(chosen.length).toBeGreaterThan(0);
    });

    it("goes on after any table it listed, giving exactly the rest", async (context) => {
      if (!engine.driver.capabilities.resumesListing) {
        context.skip("The driver lists every table at once (capabilities.resumesListing)");
        return;
      }
      const key = (table: { schema: string | null; name: string }) =>
        `${table.schema ?? ""}.${table.name}`;
      const listed: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) listed.push(...page);
      expect(listed.length).toBeGreaterThan(2);
      for (const index of [0, Math.floor(listed.length / 2), listed.length - 1]) {
        const at = listed[index] as IntrospectedTable;
        const rest: string[] = [];
        for await (const page of connection.introspect({
          after: { schema: at.schema, name: at.name },
        })) {
          rest.push(...page.map(key));
        }
        expect({ after: key(at), rest }).toEqual({
          after: key(at),
          rest: listed.slice(index + 1).map(key),
        });
      }
      // After a name that is not there (a table dropped since), it goes on from the next one.
      const second = listed[1] as IntrospectedTable;
      const rest: string[] = [];
      for await (const page of connection.introspect({
        after: { schema: second.schema, name: `${second.name.slice(0, -1)}` },
      })) {
        rest.push(...page.map(key));
      }
      expect(rest.slice(-(listed.length - 1))).toEqual(listed.slice(1).map(key));
    });

    it("offers no link for a column of a foreign key of several", async (context) => {
      if (!engine.driver.capabilities.foreignKeys) {
        context.skip("The driver reports no foreign keys (capabilities.foreignKeys)");
        return;
      }
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      const visits = tables.find(
        ({ schema, name }) => schema === engine.schema && name === "visits",
      );
      expect(visits?.columns.map((column) => column.name)).toEqual(["id", "region", "branch"]);
      // A link holds one column, and one alone matches every branch of a region.
      expect(visits?.foreignKeys).toEqual([]);
      const branches = tables.find(
        ({ schema, name }) => schema === engine.schema && name === "branches",
      );
      // Both columns are its key, which neither is by itself.
      const keyed = branches?.columns.map((key) => key.primaryKey || key.declaredPrimaryKey);
      expect(keyed).toEqual([true, true]);
    });

    it("lists tables and views with columns, keys, and foreign keys", async (context) => {
      const tables: IntrospectedTable[] = [];
      for await (const page of connection.introspect()) tables.push(...page);
      // Each schema's tables arrive together, so a listing cut short has covered the schemas it passed.
      const passed = new Set<string | null>();
      tables.forEach((table, index) => {
        const previous = tables[index - 1];
        if (previous !== undefined && previous.schema !== table.schema) passed.add(previous.schema);
        expect({ schema: table.schema, again: passed.has(table.schema) }).toMatchObject({
          again: false,
        });
      });
      for (const table of tables) {
        expect(Array.isArray(table.partitionKey) && Array.isArray(table.sortKey)).toBe(true);
        const names = new Set(table.columns.map((column) => column.name));
        for (const column of [...table.partitionKey, ...table.sortKey]) {
          expect({ table: table.name, column, known: names.has(column) }).toMatchObject({
            known: true,
          });
        }
        // A main time is one the engine keeps the table by, never a guess from a name.
        if (table.mainTime !== null) {
          const main = table.columns.find((column) => column.name === table.mainTime);
          expect({ table: table.name, holds: main?.baseType }).toEqual({
            table: table.name,
            holds: expect.stringMatching(/^date(time)?$/),
          });
          expect(table.partitionKey.length + table.sortKey.length).toBeGreaterThan(0);
        } else expect(table.mainTime).toBeNull();
      }
      if (engine.driver.capabilities.foreignKeys) {
        const orders = tables.find((table) => table.name === "orders");
        expect(orders?.foreignKeys).toEqual([
          {
            column: "customer_id",
            references: { schema: engine.schema, table: "customers", column: "id" },
            enforced: engine.declaresKeys === true ? false : expect.any(Boolean),
          },
        ]);
      } else {
        expect(tables.flatMap((table) => table.foreignKeys)).toEqual([]);
      }
      if (engine.listing !== undefined) engine.listing(tables);
      else fixtureListing(engine, tables);
      if (isLacking(engine.comments)) {
        await notObserved(context, "comments on tables and columns", engine.comments);
      }
      // System catalogs are left out.
      expect(
        tables.every(
          (table) =>
            !/^(pg_|sqlite_|information_schema|system$|INFORMATION_SCHEMA)/.test(
              table.schema ?? "",
            ) && !/^(pg_|sqlite_)/.test(table.name),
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

    /** Every stop a run sent settled, and was confirmed where the driver says it confirms. */
    const accounted = async (
      context: TestContext,
      sent: ReturnType<typeof stops>,
      expected: number,
    ) => {
      expect(sent.sent()).toBeGreaterThanOrEqual(expected);
      if (isLacking(engine.confirmsStops)) {
        await notObserved(context, "that the engine confirmed each stop", engine.confirmsStops);
        return;
      }
      const outcomes = await sent.settled();
      if (engine.driver.capabilities.cancellation === "confirmed") {
        for (const outcome of outcomes) expect(outcome).toEqual({ confirmed: true });
      }
    };

    /** That nothing of the run `id` runs in the engine any more, where the test can see it. */
    const ended = async (context: TestContext, id: string) => {
      if (isLacking(engine.running)) {
        await notObserved(
          context,
          "that a stopped statement stopped in the engine",
          engine.running,
        );
        return;
      }
      if (engine.driver.capabilities.cancellation === "confirmed") {
        expect(await engine.running(id)).toBeNull();
      }
    };

    it("cancels a slow query before its columns arrive, and stays usable", async (context) => {
      const controller = new AbortController();
      const id = runId();
      const sent = stops();
      const started = connection.run(
        { kind: "sql", text: engine.slowQuery, params: [], kinds: [] },
        { runId: id, signal: controller.signal, timeoutMs: AMPLE_MS, lingering: sent.lingering },
      );
      started.catch(() => undefined);
      // Stopped while it reads in the engine, where the test can see that.
      if (isLacking(engine.running)) {
        await sleep(200);
      } else {
        const reading = await eventually(async () => ((await seen(id)) ?? 0) > 0, 60_000);
        expect(reading).toBe(true);
      }
      const aborted = Date.now();
      controller.abort();
      const outcome = await stopped(() => started);
      expect(outcome).toMatchObject({ code: "query-cancelled", before: true });
      // The caller is answered at once; the engine's confirmation comes through `lingering`.
      expect(Date.now() - aborted).toBeLessThan(engine.stopWithinMs);
      await accounted(context, sent, 1);
      await ended(context, id);
      const after = await rowsOf(await run(connection, "SELECT 1 AS one"));
      expect(at(after.columns[0]?.data, 0)).toBe(1);
    });

    it("cancels a query while its rows arrive", async (context) => {
      const controller = new AbortController();
      const id = runId();
      const sent = stops();
      const handle = await connection.run(
        { kind: "sql", text: engine.manyRows(endless()), params: [], kinds: [] },
        { runId: id, signal: controller.signal, timeoutMs: AMPLE_MS, lingering: sent.lingering },
      );
      const started = Date.now();
      let code: string | undefined;
      try {
        for await (const _ of handle.batches) controller.abort();
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      expect(code).toBe("query-cancelled");
      expect(Date.now() - started).toBeLessThan(engine.stopWithinMs);
      await accounted(context, sent, 1);
      await ended(context, id);
      const after = await rowsOf(await run(connection, "SELECT 1 AS one"));
      expect(at(after.columns[0]?.data, 0)).toBe(1);
    });

    it("stops a slow query at its time limit", async (context) => {
      const sent = stops();
      const outcome = await stopped(() =>
        connection.run(
          { kind: "sql", text: engine.slowQuery, params: [], kinds: [] },
          options({ timeoutMs: 250, lingering: sent.lingering }),
        ),
      );
      expect(outcome.code).toBe("query-timeout");
      expect(outcome.ms).toBeLessThan(engine.stopWithinMs);
      await accounted(context, sent, 0);
      const after = await rowsOf(await run(connection, "SELECT 2 AS two"));
      expect(at(after.columns[0]?.data, 0)).toBe(2);
    });

    it("sets the engine's own time limit a little above the run's, where it has one", async (context) => {
      const { time } = engine.driver.capabilities.limits;
      if (isLacking(engine.engineLimit)) {
        if (!time) context.skip(engine.engineLimit.lacking);
        await notObserved(context, "the engine's own time limit", engine.engineLimit);
        return;
      }
      expect(time).toBe(true);
      const result = await rowsOf(await run(connection, engine.engineLimit, [], [], 10_000));
      const limit = Number(at(result.columns[0]?.data, 0));
      expect(limit).toBeGreaterThan(10_000);
      expect(limit).toBeLessThanOrEqual(12_000);
    });

    it("stops producing rows at the run's row limit, where the engine has one", async (context) => {
      if (!engine.driver.capabilities.limits.rows) {
        context.skip("The driver sets the engine no limit of rows (capabilities.limits.rows)");
        return;
      }
      const handle = await connection.run(
        { kind: "sql", text: engine.manyRows(50_000_000), params: [], kinds: [] },
        options({ maxRows: 1000 }),
      );
      let rows = 0;
      for await (const batch of handle.batches) rows += batch.length;
      // At least what was asked for; the engine stops soon after, without failing.
      expect(rows).toBeGreaterThanOrEqual(1000);
      expect(rows).toBeLessThan(1_000_000);
    });

    it("refuses to read more than the run may, where the engine enforces it", async (context) => {
      if (!engine.driver.capabilities.limits.read) {
        context.skip(
          "The driver sets the engine no limit of what it reads (capabilities.limits.read)",
        );
        return;
      }
      const error = await failure(
        (async () => {
          const handle = await connection.run(
            { kind: "sql", text: engine.slowQuery, params: [], kinds: [] },
            options({ maxReadBytes: 1_000_000 }),
          );
          for await (const _ of handle.batches) {
            // Read everything.
          }
        })(),
      );
      expect(error.code).toBe("query-failed");
      expect(error.message).toMatch(/reads more data/);
    });

    it("refuses a run whose signal is already aborted", async () => {
      const controller = new AbortController();
      controller.abort();
      const error = await failure(
        connection.run(
          { kind: "sql", text: "SELECT 1", params: [], kinds: [] },
          { runId: runId(), signal: controller.signal, timeoutMs: 1000 },
        ),
      );
      expect(error.code).toBe("query-cancelled");
    });

    it("releases the connection, and stops the work, when reading stops early", async (context) => {
      for (let i = 0; i < 3; i++) {
        const id = runId();
        const sent = stops();
        const handle = await connection.run(
          { kind: "sql", text: engine.manyRows(endless()), params: [], kinds: [] },
          { runId: id, signal: signal(), timeoutMs: AMPLE_MS, lingering: sent.lingering },
        );
        expect(handle.columns).toHaveLength(2);
        for await (const batch of handle.batches) {
          expect(batch.length).toBeGreaterThan(0);
          break;
        }
        // Where stopping early sent the engine a stop, the stop is accounted for.
        await accounted(context, sent, 0);
        await ended(context, id);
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

    it("says what the engine calls a run, and what it read however it ends, where the engine says", async (context) => {
      const sql = (text: string) => ({ kind: "sql", text, params: [], kinds: [] });
      const whole = reads();
      const handle = await connection.run(
        sql(engine.manyRows(5000)),
        options({ reportRead: whole.report }),
      );
      expect(handle.engineId === null || typeof handle.engineId === "string").toBe(true);
      for await (const _ of handle.batches) {
        // Read everything.
      }
      const failing = engine.failsAfterReading;
      if (isLacking(failing)) {
        expect(whole.all).toEqual([]);
        await notObserved(context, "what a statement read, however it ends", failing);
        return;
      }
      const inBytes = engine.readIn === "bytes";
      /** What a statement read, in what its engine counts. */
      const counted = (read: RunRead | undefined) => (inBytes ? read?.bytes : read?.rows);
      const read = await totals(whole);
      expect(counted(read)).toBeGreaterThan(0);
      expect(read?.bytes).toBeGreaterThan(0);
      if (inBytes) expect(read?.rows).toBeNull();
      if (!engine.driver.capabilities.billsByRead) expect(read?.billedBytes).toBeNull();
      // A statement that fails after reading.
      const failed = reads();
      const error = await failure(
        (async () => {
          const reading = await connection.run(
            sql(failing),
            options({ reportRead: failed.report }),
          );
          for await (const _ of reading.batches) {
            // Read until it fails.
          }
        })(),
      );
      expect(error.code).toBe("query-failed");
      expect(counted(await totals(failed))).toBeGreaterThan(0);
      // A statement cancelled while its rows arrive.
      const controller = new AbortController();
      const cancelled = reads();
      const endlessHandle = await connection.run(
        sql(engine.manyRows(endless())),
        options({ signal: controller.signal, reportRead: cancelled.report }),
      );
      await expect(
        (async () => {
          for await (const _ of endlessHandle.batches) controller.abort();
        })(),
      ).rejects.toMatchObject({ code: "query-cancelled" });
      expect(counted(await totals(cancelled))).toBeGreaterThan(0);
    });

    it("ends runs in flight when it is closed", async () => {
      const own = await engine.driver.connect(engine.config, engine.context);
      const work = stopped(() =>
        own.run({ kind: "sql", text: engine.slowQuery, params: [], kinds: [] }, options()),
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
