import type { BaseType, Join, NoviError, TemporalStorage, TimeUnit } from "@novi/core";
import type { FunctionRegistry, ResolvedCall } from "@novi/query";
import type { LexerSyntax } from "./native/lexer.ts";
import type { ParamKind, RenderTarget, Sql } from "./sql.ts";

/**
 * Dialects: what differs between SQL engines. The compiler writes every
 * statement through one, so a new engine is a new dialect: quoting and
 * placeholders, a small set of time primitives, the functions it writes
 * itself (the rest are written through their expansions), and how its
 * errors read.
 */

/**
 * What a time value in a statement is. The compiler tracks it for every
 * temporal expression, converts between them as an operation needs, and
 * tells the driver how to read each output column (`ColumnDecoding.time`).
 *
 * | Kind | The SQL value is |
 * | --- | --- |
 * | `instant` | A point in time (`timestamptz`; epoch milliseconds in SQLite). |
 * | `source-local` | Wall-clock time on the data source's zone (a column stored without a zone). |
 * | `report-local` | Wall-clock time on the report zone (a truncated bucket). |
 * | `date` | A calendar day; as a time, its midnight in the report zone. |
 */
export type TimeRep = "instant" | "source-local" | "report-local" | "date";

/** An expression written for a dialect, with what the compiler knows of its value. */
export interface Compiled {
  sql: Sql;
  type: BaseType;
  /** For dates and times: what the SQL value is. */
  time?: TimeRep | undefined;
  /**
   * For a table's column read as it is stored: how it stores times and the
   * column itself, so a comparison with a constant can compare the column
   * directly (and use an index) instead of converting every row.
   */
  stored?: { storage: TemporalStorage; column: Sql } | undefined;
  /** For a constant: its value, so writers can work on it before binding (a `LIKE` pattern). */
  literal?:
    | { value: string | number | boolean | null; as?: "date" | "datetime" | undefined }
    | undefined;
}

/** Where and how a statement runs: what the time functions are computed against. */
export interface TimeSettings {
  /** The zone buckets and relative dates are computed in. */
  reportTimeZone: string;
  /** The zone a date and time stored without one is read in. */
  sourceTimeZone: string;
  /** The day a week starts on, 0 for Sunday. */
  weekStart: number;
}

/** What a function writer gets: the call, its compiled arguments, and the means to write more. */
export interface CallContext {
  call: ResolvedCall;
  args: Compiled[];
  dialect: Dialect;
  settings: TimeSettings;
  /** Conversions between kinds of time values, built on the dialect's primitives. */
  time: TimeOps;
  /** Records that the dialect cannot write this call (a diagnostic) and gives a placeholder. */
  unsupported(message: string): Compiled;
}

/** Writes one registry function for a dialect. */
export type FunctionWriter = (context: CallContext) => Compiled;

/** Where a needle must be found in text. */
export type TextMatch = "contains" | "starts" | "ends";

/** Comparison operators, as the compiler writes them. */
export type Comparison = "=" | "<>" | "<" | "<=" | ">" | ">=";

/** Conversions and comparisons of times, shared by every dialect. */
export interface TimeOps {
  /** The value as an instant. */
  toInstant(value: Compiled): Sql;
  /** The value as wall-clock time in the report zone. */
  toReportLocal(value: Compiled): Sql;
  /** Two times compared, converting as little as possible (a stored column against a constant not at all). */
  compare(operator: Comparison, left: Compiled, right: Compiled): Sql;
}

/** Parts of a wall-clock time a dialect can extract, as whole numbers. */
export type ClockPart =
  | "year"
  | "quarter"
  | "month"
  | "day"
  | "hour"
  | "minute"
  | "second"
  | "dow"
  | "doy";

/**
 * The time primitives a dialect implements. Everything else about time
 * (buckets in the report zone, parts, differences, comparisons) is built on
 * these by the compiler.
 */
export interface TimeDialect {
  /** A column as it is stored, as a time value. */
  read(column: Sql, storage: TemporalStorage): { sql: Sql; time: TimeRep };
  /** An instant as wall-clock time in `zone`. */
  toLocal(instant: Sql, zone: string): Sql;
  /** Wall-clock time in `zone` as an instant. */
  fromLocal(local: Sql, zone: string): Sql;
  /** A calendar day as wall-clock time at its midnight. */
  dateToLocal(date: Sql): Sql;
  /** The calendar day of a wall-clock time. */
  localToDate(local: Sql): Sql;
  /** Wall-clock time truncated to the start of its unit; weeks start on `weekStart` (0 for Sunday). */
  truncate(local: Sql, unit: TimeUnit, weekStart: Sql): Sql;
  /** A part of a wall-clock time as a whole number; `dow` counts from 0 for Sunday. */
  part(local: Sql, part: ClockPart): Sql;
  /** Wall-clock time moved by whole days or months (the day clamped to the month's last). */
  addLocal(local: Sql, amount: Sql, unit: "day" | "month"): Sql;
  /** An instant moved by whole minutes. */
  addMinutes(instant: Sql, minutes: Sql): Sql;
  /** Seconds since 1970: of an instant, or of a wall-clock time read as if on UTC. */
  epochSeconds(value: Sql, kind: "instant" | "local"): Sql;
  /** The current instant. */
  now(): Sql;
  /** How a time value is handed to the driver in the final select list. */
  output(value: Sql, time: TimeRep): Sql;
}

/** A SQL engine's dialect. */
export interface Dialect extends RenderTarget {
  /** Its id, as drivers name it (`postgres`, `sqlite`). */
  id: string;
  displayName: string;
  /** The most parameters one statement may bind. More is refused with a clear error. */
  maxParams: number;
  /** The longest list one `IN` holds; longer lists are split into several joined by `OR`. */
  maxInList: number;
  /** The join strategies it can write. */
  joinStrategies: ReadonlySet<Join["strategy"]>;
  /** The registry functions it writes itself; others are written through their expansions, or unsupported. */
  functions: Readonly<Record<string, FunctionWriter>>;
  time: TimeDialect;
  /** A sort key with missing values last, in either direction. */
  orderKey(value: Sql, direction: "asc" | "desc"): Sql;
  /** True division: a fraction even for whole numbers, and missing when dividing by zero. */
  divide(dividend: Sql, divisor: Sql): Sql;
  /** Whole-number division of whole numbers, rounding toward zero. */
  intDivide(dividend: Sql, divisor: Sql): Sql;
  /** A number rounded toward zero to a whole number. */
  truncate(value: Sql): Sql;
  /** A number as a whole number of the type the engine's functions take for counts and positions. */
  toInteger(value: Sql): Sql;
  /**
   * Whether text contains, starts with, or ends with other text, ignoring case
   * unless `caseSensitive`. `%` and `_` in the needle are matched as
   * themselves (see `likePattern`).
   */
  textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql;
  /** Text joined, missing when any part is missing. */
  joinText(parts: readonly Sql[]): Sql;
  /** A value in the final select list: how the driver receives booleans and the like. */
  output(value: Compiled): Sql;
  /** The row limit clause. `rows` is a checked whole number. */
  limit(rows: number): Sql;
  /** The engine's error as a Novi error, with a code and a message a person can act on. */
  mapError(error: unknown): NoviError;
  /** How the native-query lexer reads strings, identifiers, comments, and placeholders. */
  syntax: LexerSyntax;
  /** How a field filter's column is assumed to store times when its metadata is unknown. */
  defaultTemporalStorage: TemporalStorage;
}

/** The dialects a server offers. An instance, so tests and plugins can make their own. */
export interface DialectRegistry {
  get(id: string): Dialect | undefined;
  list(): Dialect[];
  /** Adds a dialect. Throws when the id is taken: that is a programming error. */
  register(dialect: Dialect): void;
}

export function createDialectRegistry(dialects: readonly Dialect[] = []): DialectRegistry {
  const byId = new Map<string, Dialect>();
  const registry: DialectRegistry = {
    get: (id) => byId.get(id),
    list: () => [...byId.values()],
    register(dialect) {
      if (byId.has(dialect.id))
        throw new Error(`The dialect "${dialect.id}" is already registered.`);
      byId.set(dialect.id, dialect);
    },
  };
  for (const dialect of dialects) registry.register(dialect);
  return registry;
}

/**
 * The registry functions a dialect can run: those it writes itself, and
 * those whose expansion uses only functions it can run. This is the
 * `supports` list the builder reads (pass it to `resolve` and the listings
 * of `@novi/query`).
 */
export function supportedFunctions(dialect: Dialect, functions: FunctionRegistry): Set<string> {
  const known = new Map<string, boolean>();
  const visiting = new Set<string>();
  const supported = (name: string): boolean => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    if (visiting.has(name)) return false;
    visiting.add(name);
    const def = functions.get(name);
    let result = false;
    if (def && Object.hasOwn(dialect.functions, name)) result = true;
    else if (def?.expand && def.expandsTo) result = def.expandsTo.every(supported);
    visiting.delete(name);
    known.set(name, result);
    return result;
  };
  return new Set(
    functions
      .list()
      .map((def) => def.name)
      .filter(supported),
  );
}

/** The cast kinds parameters take, by the base type of the value they stand for. */
export function paramKindFor(type: BaseType, value: string | number | boolean | null): ParamKind {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "number";
  if (type === "date") return "date";
  return "text";
}
