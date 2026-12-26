import type { BaseType, ColumnDecoding } from "@novi/core";
import { clockStart, parseTime, zonedParts } from "@novi/core";
import { afterAll, beforeAll, describe, expect, type TestContext, it as vitestIt } from "vitest";
import type { ParamKind, SqlParam } from "../src/index.ts";
import {
  type Engine,
  type EngineDescriptor,
  type EngineInstance,
  isLacking,
  type Lacking,
} from "./engines/descriptor.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { columnsOf, nativeTable, TABLES } from "./fixtures.ts";

export type { Engine, EngineDescriptor } from "./engines/descriptor.ts";

/**
 * The engines tests run compiled SQL on, as their descriptors say
 * (`engines/<id>.ts`, registered in `engines/index.ts`): embedded ones
 * (SQLite, DuckDB, PGlite), servers the run started (PostgreSQL,
 * ClickHouse, MariaDB, InfluxDB 3) where their programs are here, and those
 * an address names (MySQL, a Redshift cluster). Each holds the fixture
 * tables. Results are decoded the way a driver and the result normalizer
 * would, from the decoding the compiler returns, so engines can be compared
 * value by value.
 *
 * A shared test runs its cases on each engine in a block of its own
 * (`forEachEngine`), so a case that does not apply to an engine, or whose
 * engine cannot start here, is skipped saying why, and the run's summary
 * (`scripts/engine-cases-reporter.mjs`) says how many cases ran on each.
 */

export type Value = string | number | boolean | null;

export interface Zones {
  reportTimeZone: string;
  sourceTimeZone: string;
}

/**
 * Closes engines whose tests will not run, and gives why. One of somebody
 * else's warehouse holds what its close drops.
 */
async function givenUp(engines: readonly Engine[], reason: unknown): Promise<unknown> {
  const closed = await Promise.allSettled(engines.map((engine) => engine.close()));
  const failed = closed.flatMap((each) => (each.status === "rejected" ? [each.reason] : []));
  if (failed.length === 0) return reason;
  return new AggregateError(
    [reason, ...failed],
    "An engine for the tests could neither be made ready nor closed.",
  );
}

/** Makes the fixture tables in an engine just opened, which is closed where one cannot be made. */
export async function withFixtures(engine: Engine): Promise<Engine> {
  try {
    for (const table of TABLES) {
      await engine.create(
        table.name,
        columnsOf(table, engine.descriptor),
        table.rows as SqlParam[][],
      );
    }
  } catch (error) {
    throw await givenUp([engine], error);
  }
  return engine;
}

/** Opens one engine of a descriptor with the fixture tables, or says why it cannot start. */
export async function openInstance(instance: EngineInstance): Promise<Engine | Lacking> {
  const opened = await instance.open();
  return isLacking(opened) ? opened : withFixtures(opened);
}

/**
 * Opens every engine registered for tests with the fixture data, and says
 * which could not start here. For a test that compares engines with each
 * other; a test of each engine's own answers runs in `forEachEngine`.
 */
export async function openAll(
  instances = DESCRIPTORS.flatMap((descriptor) => descriptor.instances),
): Promise<{ engines: Engine[]; lacking: Map<string, string> }> {
  const opened = await Promise.allSettled(instances.map((instance) => openInstance(instance)));
  const engines: Engine[] = [];
  const lacking = new Map<string, string>();
  const failed: unknown[] = [];
  opened.forEach((each, index) => {
    if (each.status === "rejected") failed.push(each.reason);
    else if (isLacking(each.value)) lacking.set(instances[index]?.name ?? "", each.value.lacking);
    else engines.push(each.value);
  });
  // Nobody is given the others to close.
  if (failed.length > 0) throw await givenUp(engines, failed[0]);
  return { engines, lacking };
}

/** `openAll`'s engines. */
export async function openEngines(): Promise<Engine[]> {
  return (await openAll()).engines;
}

/** A case of a test: `it`, given its context, which may skip it saying why. */
export type Case = (name: string, fn: (context: TestContext) => unknown, timeout?: number) => void;

/** What a block of one engine's cases is given (`forEachEngine`). */
export interface EngineBlock {
  /**
   * The engine of the block, as a list of one (shared tests read a list of
   * engines): open, with the fixture tables, from the block's first hook
   * to its last; empty where the engine cannot start here.
   */
  engines: Engine[];
  /** The engine's descriptor. */
  descriptor: EngineDescriptor;
  /** Which of its engines this is. */
  instance: EngineInstance;
  /** `it`, whose cases skip, saying why, where the engine cannot start here. */
  it: Case;
}

/**
 * Defines `body`'s tests once for each engine registered for tests, each in
 * a block of its own named for the engine (and marked so, `meta.engine`, for
 * the run's summary). In each block the engine is opened before the first
 * test and closed after the last; one that cannot start here leaves every
 * case of its block skipped with the reason.
 */
export function forEachEngine(
  body: (block: EngineBlock) => void,
  options: {
    /** Only these engines' blocks: for an engine's own tests, in its own file. */
    of?: readonly EngineDescriptor[];
  } = {},
): void {
  for (const descriptor of options.of ?? DESCRIPTORS) {
    for (const instance of descriptor.instances) {
      describe(instance.name, { meta: { engine: instance.name } }, () => {
        const engines: Engine[] = [];
        let lacking: string | undefined;
        beforeAll(async () => {
          const opened = await openInstance(instance);
          if (isLacking(opened)) lacking = opened.lacking;
          else engines.push(opened);
        });
        afterAll(async () => {
          for (const engine of engines.splice(0)) await engine.close();
        });
        const it: Case = (name, fn, timeout) =>
          vitestIt(
            name,
            async (context) => {
              if (lacking !== undefined) {
                context.skip(lacking);
                return;
              }
              await fn(context);
            },
            timeout,
          );
        body({ engines, descriptor, instance, it });
      });
    }
  }
}

/** The first answer given to each question asked on every engine, by `agreedKey`. */
const agreed = new Map<string, { engine: string; answer: unknown }>();
/** How many times the running case has asked each question, so asking again is a question of its own. */
const asked = new Map<string, number>();
let askedIn: string | undefined;

/**
 * Holds `answer` the same on every engine. A shared file runs its engines'
 * blocks one after another, in the order the descriptors are registered, and
 * a case is named alike in each block past the block's own name; so the first
 * engine to answer a case's `question` (its `n`th asking, if the case asks it
 * again) sets the answer, and every engine after it is held to it. An engine
 * run alone (`vitest -t`) is held to nothing.
 */
export function expectAgreed(engine: Engine, answer: unknown, question = ""): void {
  const test = expect.getState().currentTestName ?? "";
  if (test !== askedIn) {
    askedIn = test;
    asked.clear();
  }
  const n = (asked.get(question) ?? 0) + 1;
  asked.set(question, n);
  // The case's name without the engine's block, which is its first part.
  const key = [test.split(" > ").slice(1).join(" > "), question, n].join("\u0000");
  const first = agreed.get(key);
  if (first === undefined) {
    agreed.set(key, { engine: engine.name, answer });
    return;
  }
  expect({ engine: engine.name, answer, as: first.engine }).toEqual({
    engine: engine.name,
    answer: first.answer,
    as: first.engine,
  });
}

/**
 * Fills `table`, which `create` made, with a row for each whole number from
 * `from` to `to`: in the engine's SQL where it makes such numbers
 * (`EngineDescriptor.sequence`), each row the SQL `columns` gives of the
 * number's; else as the values `row` gives (`Engine.append`).
 */
export async function insertNumbers(
  engine: Engine,
  table: string,
  range: { from: number; to: number },
  columns: (n: string) => readonly string[],
  row: (n: number) => SqlParam[],
): Promise<void> {
  const { sequence } = engine.descriptor;
  if (isLacking(sequence)) {
    if (engine.append === undefined)
      throw new Error(`${engine.name} can make no rows: ${sequence.lacking}`);
    const rows: SqlParam[][] = [];
    for (let n = range.from; n <= range.to; n++) rows.push(row(n));
    await engine.append(table, rows);
    return;
  }
  const { with: start, from, n } = sequence(range.from, range.to);
  await engine.raw(
    `INSERT INTO ${nativeTable(engine, table)} ${start ?? ""} SELECT ${columns(n).join(", ")} FROM ${from}`,
    [],
  );
}

/** `it`, whose cases each skip saying `reason`, where one is given. */
export function skippingFor(it: Case, reason: string | undefined): Case {
  if (reason === undefined) return it;
  return (name, _fn, timeout) => it(name, (context) => context.skip(reason), timeout);
}

/**
 * Why the engine is declared not to compute a registry function
 * (`Differences.lacks`), or not of a value of `type`
 * (`Differences.withholds`); undefined where it computes it.
 */
export function whyLacking(engine: Engine, fn: string, type?: BaseType): string | undefined {
  const { lacks, withholds } = engine.descriptor.differences;
  const withheld = withholds?.[fn];
  if (type !== undefined && withheld?.types.includes(type)) return withheld.why;
  return lacks?.[fn];
}

/** Skips a case of a function the engine lacks (`whyLacking`), saying why. Whether it did: the case returns. */
export function skipsLacking(
  context: TestContext,
  engine: Engine,
  fn: string,
  type?: BaseType,
): boolean {
  const reason = whyLacking(engine, fn, type);
  if (reason === undefined) return false;
  context.skip(reason);
  return true;
}

/**
 * Defines `body`'s tests once for each dialect registered for tests, each in
 * a block named for its engine (and marked so, for the run's summary): for
 * what the compiler writes or refuses, where no engine is opened.
 */
export function forEachDialect(
  body: (descriptor: EngineDescriptor) => void,
  options: { of?: readonly EngineDescriptor[] } = {},
): void {
  for (const descriptor of options.of ?? DESCRIPTORS) {
    describe(descriptor.id, { meta: { engine: descriptor.id } }, () => body(descriptor));
  }
}

/**
 * A driver's value read the way the result normalizer reads it: numbers as
 * numbers, booleans as booleans, times as epoch milliseconds.
 */
export function decode(value: unknown, decoding: ColumnDecoding, zones: Zones): Value {
  if (value === null || value === undefined) return null;
  const time = decoding.time;
  if (time !== undefined) {
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    const text = String(value);
    switch (time) {
      case "instant":
        return parseTime(text, "UTC");
      case "report-local": {
        // A reading Novi computed: a bucket's first reading stands for its first moment.
        const at = parseTime(text, "UTC");
        return at === null ? null : clockStart(zonedParts(at, "UTC"), zones.reportTimeZone);
      }
      case "source-local":
        return parseTime(text, zones.sourceTimeZone);
      case "date":
        return parseTime(text.slice(0, 10), zones.reportTimeZone);
    }
  }
  switch (decoding.baseType) {
    case "integer":
    case "float":
    case "decimal": {
      const number = typeof value === "number" ? value : Number(String(value));
      return Number.isFinite(number) ? number : null;
    }
    case "boolean":
      return value === true || value === 1 || value === 1n || value === "t" || value === "true";
    case "date":
    case "datetime":
      return parseTime(String(value), zones.reportTimeZone);
    default:
      return typeof value === "bigint" ? value.toString() : (value as Value);
  }
}

/** Runs a compiled statement and decodes its rows. */
export async function run(
  engine: Engine,
  request: { text: string; params: readonly SqlParam[]; kinds?: readonly ParamKind[] },
  decoding: readonly ColumnDecoding[],
  zones: Zones,
): Promise<Value[][]> {
  const rows = await engine.raw(request.text, request.params, request.kinds);
  return rows.map((row) =>
    row.map((value, index) => decode(value, decoding[index] ?? { baseType: "unknown" }, zones)),
  );
}

/** Rounds floating-point noise away so engines can be compared. */
export const tidy = (rows: Value[][]): Value[][] =>
  rows.map((row) =>
    row.map((value) => (typeof value === "number" ? Number(value.toPrecision(12)) : value)),
  );

declare module "vitest" {
  export interface TaskMeta {
    /** The engine a case of a shared test ran on (`forEachEngine`). */
    engine?: string;
  }
  export interface ProvidedContext {
    /**
     * The PostgreSQL server of the run (`scripts/postgres-test-server.mjs`):
     * the one `NOVI_TEST_POSTGRES_URL` names, or one started for the run;
     * or why there is none.
     */
    postgres: {
      url: string | null;
      ca: string | null;
      version: string | null;
      locale: string | null;
      reason: string | null;
    };
    /** The ClickHouse server of the run (`scripts/clickhouse-test-server.mjs`), or why there is none. */
    clickhouse: { url: string | null; reason: string | null };
    /** The MariaDB server of the run (`scripts/mariadb-test-server.mjs`), or why there is none. */
    mariadb: {
      server: { host: string; port: number; user: string; password: string } | null;
      reason: string | null;
    };
    /** The InfluxDB server of the run (`scripts/influxdb-test-server.mjs`) and its admin token, or why there is none. */
    influxdb: { url: string | null; token: string | null; reason: string | null };
    /**
     * A second InfluxDB server, which reads at most two of a table's files in
     * one query (`scripts/influxdb-files-test-server.mjs`), or why there is none.
     */
    influxdbFiles: { url: string | null; token: string | null; reason: string | null };
  }
}
