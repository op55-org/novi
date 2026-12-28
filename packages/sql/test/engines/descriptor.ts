import type { BaseType, TemporalStorage } from "@novi/core";
import type { Dialect, NativeLanguage, ParamKind, SqlParam } from "../../src/index.ts";
import type { PlanRequest, PlanShape } from "../plans.ts";

/**
 * An engine's part in the compiler's tests: one descriptor in a file of its
 * own (`engines/<id>.ts`), registered by one line in `engines/index.ts`.
 * Shared tests read descriptors and name no engine: what differs between
 * engines (how one is opened, its column types, how it holds numbers and
 * doubles that are not finite, its limits, and each stated difference from
 * the common answer with its reason) is said here, and every expected
 * answer stays in the test that checks it.
 */
export interface EngineDescriptor {
  /** The dialect's id, which a data source of the engine stores. */
  id: string;
  dialect: Dialect;
  /**
   * The languages its questions are written in by hand: its SQL (the
   * dialect) first, then any of its own (InfluxQL), as the server registers
   * them (`registry.test.ts`).
   */
  languages: readonly (Dialect | NativeLanguage)[];
  /** The schema the tests' tables are made in, as the engine reports it; null where it has none. */
  schema: string | null;
  /**
   * The engines the tests run statements on: one, or several where one
   * dialect runs on more than one (PostgreSQL on a server and on PGlite):
   * the shared tests run on the first that can start here, the dialect's
   * own on each (`forEachEngine`).
   */
  instances: readonly EngineInstance[];
  /** The engine's database type for each kind of column the shared tests make. */
  types: ColumnTypes;
  /** Independent expectations for stored-column joins, including the SQL for text. */
  keys: {
    /** Present counts (seconds, milliseconds) shown as missing, or why none can be stored. */
    blankEpoch: [NonNullable<SqlParam>, NonNullable<SqlParam>] | string;
    /**
     * A day, local time and instant read as missing, or why those cases do not exist. An
     * instant is null where its usual type holds none; `blankEnds` then names the type that does.
     */
    blankCalendar: [NonNullable<SqlParam>, NonNullable<SqlParam>, SqlParam] | string;
    /** Types of time that keep more than one value read as missing, such as either infinity. */
    blankEnds?: readonly {
      name: string;
      base: "date" | "datetime";
      type: string;
      storage: TemporalStorage;
      blanks: readonly [NonNullable<SqlParam>, NonNullable<SqlParam>];
    }[];
    /** The physical time type where the general text fixture is not a key. */
    clockType?: string;
    /** The spelling the connector's catalog query reports, by column name. */
    catalog(engine: Engine, table: string): Promise<unknown[][]>;
    /** Extra catalog and result spellings with their independent fixture group. */
    spellings?: [BaseType, string | null, ...string[]][];
    /** Kinds or individual fixture declarations the engine cannot promise to match. */
    refused?: readonly string[];
    /** Where an ordinary index supports a join lookup, how to see it in the plan. */
    index?: { explain: string; analyze: string; read: RegExp; merge?: boolean };
    /** Other high-cardinality key kinds, and distinct values for testing an index probe. */
    probes?: [BaseType, string, (sequence: string) => string][];
    doubles?: boolean;
    /** A time column required on every row, named by the engine. */
    requiredTime?: string;
    decimalToInteger?: (left: string, right: string) => string;
    /** Explicit refusal of every type, including the fixture defaults. */
    none?: true;
    text?(left: string, right: string, fieldType?: string, keyType?: string): string;
    /** Any declared type can hold text under the column's collation. */
    binaryStorage?: boolean;
    /** Grouped readings which can stand for more than one stored value. */
    changedGroups?: (string | [BaseType, string])[];
    numbers: "exact" | "whole" | "signed" | "separate";
    /** A column whose own collation ignores case. */
    folded?: string;
    /** SQL types available for the other families of values. */
    other?: Partial<Record<"date" | "time" | "datetime" | "binary" | "unknown" | "json", string>>;
    /** Names in textTypes which have an exact comparison besides a UUID's. */
    strings?: string[];
    /** Widths too large to promote alongside another whole number. */
    separate?: string[];
  };
  /** SQL that reads `value` (SQL: a number, or text holding one) as a double, exactly. */
  asDouble(value: string): string;
  /**
   * The type its driver reports for a column of a native question's result
   * read from a table column of `type` that may hold missing values.
   */
  nullable(type: string): string;
  /** SQL that reads `column` as text, as the engine writes such a cast. */
  asText(column: string): string;
  /** Its exact decimals, or why it has none. */
  decimals: Decimals | Lacking;
  /** Its number types, each tested at its extremes (`typed-vectors.test.ts`). */
  numberTypes: readonly NumberType[];
  /**
   * How a double that is not finite is written as a constant of its SQL,
   * or why its tables hold none.
   */
  nonFinite: NonFinite | Lacking;
  /**
   * The rows `from` to `to` (both included) of one column of whole
   * numbers, as its SQL makes them, for an `INSERT … SELECT` of many rows.
   * A `Lacking` where its SQL cannot write, and tables are given rows
   * instead (`Engine.append`).
   */
  sequence: ((from: number, to: number) => Sequence) | Lacking;
  /**
   * Its types a column offered as text may be stored in that are not text
   * (an enum, a UUID, an address, padded text), each with values it holds;
   * or why it has none. `stored-text.test.ts` holds each to what text means.
   */
  textTypes: readonly TextType[] | Lacking;
  /**
   * Its types a column offered as true or false may be stored in that hold
   * numbers, each with the numbers it holds; or why it has none.
   * `typed-vectors.test.ts` holds any number but zero to be true.
   */
  flagTypes: readonly FlagType[] | Lacking;
  /** SQL a person writes for times: made from whole numbers, read, and moved. */
  times: TimeSql;
  /**
   * A type of instant finer than the millisecond, or why the engine's
   * instants stop at the millisecond. `fine-times.test.ts` holds a filter
   * on a time as shown, cut to the millisecond, to select the rows it
   * stands for.
   */
  fineInstant: FineTime | Lacking;
  /** The same for wall-clock readings. */
  fineLocal: FineTime | Lacking;
  /**
   * The first and last millisecond since 1970 the engine reads a stored
   * number of seconds or milliseconds as, within a result's calendar; a
   * number past either is missing.
   */
  countedTimes: readonly [number, number];
  /**
   * SQL that makes an index named `name` by which the engine reads a range
   * of `column` of `table` (a name as `nativeTable` writes it), made before
   * the table has rows; or why it keeps none.
   */
  rangeIndex: ((table: string, name: string, column: string) => string) | Lacking;
  /**
   * SQL that makes `table` (a name as `nativeTable` writes it) with
   * `columns` (name and type), kept in the order of the first: its primary
   * key, or its sort key where the engine has those alone
   * (`differences.keyless`); or why the engine keeps no table in the order
   * of a column.
   */
  orderedTable: ((table: string, columns: readonly [string, string][]) => string) | Lacking;
  /**
   * SQL that gathers the planner's statistics of `table`, just filled,
   * where the engine plans by them and does not gather them as rows come.
   */
  statistics?: ((table: string) => string) | undefined;
  /**
   * The shape of a statement's plan, read from the engine's own
   * (`plans.ts`); or why it is not read.
   */
  plan: ((engine: Engine, request: PlanRequest) => Promise<PlanShape>) | Lacking;
  /** What the engine is expected to lack, and how it differs from the common answer. */
  differences: Differences;
}

/** SQL a person writes for times stored in the types `ColumnTypes` names. */
export interface TimeSql {
  /**
   * The instant `seconds` (SQL: a whole number) after 1970-01-01T00:00:00Z,
   * for a column of `commonInstant`; in an `INSERT … SELECT` of `sequence`'s
   * rows, so never asked of an engine whose SQL cannot write.
   */
  instant(seconds: string): string;
  /** The reading of UTC's clock at that instant, for a column of `local`; as `instant`. */
  local(seconds: string): string;
  /** The day `days` (SQL: a whole number) after 1970-01-01, for a column of `date`; as `instant`. */
  date(days: string): string;
  /**
   * `column` (a quoted name) of `commonInstant` or `local`, read as a time
   * a bound instant is compared with: the column itself where it holds one.
   */
  read(column: string): string;
  /** `column`, read as `read` reads it, moved by `days` days and then `hours` hours with no zone. */
  add(column: string, days: number, hours: number): string;
}

/** A type of time finer than the millisecond (`EngineDescriptor.fineInstant`). */
export interface FineTime {
  /** The engine's type, as a column of it is made and as its driver reports it. */
  type: string;
  /** How its driver says the type stores a time. */
  storage: TemporalStorage;
  /**
   * The value a row is given for the instant `iso` names (ISO 8601 in UTC,
   * six digits of a second), or for its UTC reading.
   */
  value(iso: string): SqlParam;
}

/** A type a column offered as true or false is stored in that holds numbers. */
export interface FlagType {
  sql: string;
  /** One value a row. */
  values: readonly (number | null)[];
}

/** A type a column offered as text is stored in that is not text. */
export interface TextType {
  /** The column's name in the test table. */
  name: string;
  /** The engine's type. */
  type: string;
  /** A statement that makes the type, where the engine needs one. */
  before?: string;
  /** One value a row, rows 1 to 4, as text. */
  values: readonly (string | null)[];
  /** Text that is no value's text, though the type may read some of it as one. */
  foreign: readonly string[];
  /** Whether the dialect compares the stored column in a filter for one value. */
  stored: boolean;
  /**
   * The type a driver reports for the column of a native question, and
   * whether a filter for one value compares it as stored, where they
   * differ from the table's.
   */
  native?: { type: string; stored: boolean };
}

/** Why something is not there: shown where a case is skipped for it. */
export interface Lacking {
  lacking: string;
}

/** Whether a member of a descriptor is there, or says why it is not. */
export const isLacking = (value: unknown): value is Lacking =>
  typeof value === "object" && value !== null && "lacking" in value;

/** One engine a descriptor's dialect runs on. */
export interface EngineInstance {
  /**
   * How a case names it: the dialect's id, or more where two engines share
   * one (`postgres (server)`).
   */
  name: string;
  /** Why it cannot start here, where that is known before it is tried. */
  absent?(): string | undefined;
  /**
   * Opens it, empty: tables are made in it by the harness. `Lacking` where
   * it cannot start on this machine (no server here), with the reason.
   */
  open(): Promise<Engine | Lacking>;
}

/** A test engine, open: what tests run statements on. */
export interface Engine {
  id: string;
  /**
   * How a failure names it: its id, or more where two engines share one
   * (PostgreSQL on PGlite and on a server answer to the same expectations).
   */
  name: string;
  dialect: Dialect;
  /** What the engine is, for the tests: set by the harness when it opens. */
  descriptor: EngineDescriptor;
  /**
   * Where another engine runs this one's statements, with stand-ins for
   * its functions (Redshift on PGlite), why: results check the dialect's
   * logic, not this engine's planner or limits. Absent for the engine itself.
   */
  standIn?: string | undefined;
  /**
   * On a stand-in that gives the second output of a name one of its own
   * (`x_1`), though the engine does not, why: the case that has a real
   * output of that name is left out.
   */
  renamesRepeated?: string | undefined;
  /**
   * On a stand-in that takes names differing only in case for one, though
   * the engine tells them apart, why: the case that needs two is skipped.
   */
  oneCase?: string | undefined;
  /**
   * Whether its statements run in this process (an embedded engine, or one
   * standing in), so their work is this process's processor time; else on
   * a server, timed by the clock.
   */
  inProcess: boolean;
  /** Column names as the engine reports them, before any are made unique. */
  names(text: string, params?: readonly SqlParam[]): Promise<string[]>;
  /**
   * Runs a statement and gives its rows as the engine's driver would hand
   * them over; `kinds` are the parameters' kinds, which a driver may bind by.
   */
  raw(
    text: string,
    params: readonly SqlParam[],
    kinds?: readonly ParamKind[],
  ): Promise<unknown[][]>;
  /**
   * Creates a table in the tests' schema with `columns` (name and the
   * engine's type, which may hold missing values), and inserts `rows`.
   */
  create(table: string, columns: [string, string][], rows: readonly SqlParam[][]): Promise<void>;
  /**
   * Adds rows to a table `create` made, for an engine whose SQL cannot
   * (InfluxDB's query API only reads): tests that load a table with
   * `INSERT` give such an engine the rows instead.
   */
  append?(table: string, rows: readonly SqlParam[][]): Promise<void>;
  /** Runs a language of the engine's own (InfluxQL), values named by number: the answer as the server sent it. */
  native?(language: string, text: string, params: readonly SqlParam[]): Promise<string>;
  close(): Promise<void>;
}

/**
 * The engine's database type for each kind of column the shared tests
 * make. A column may hold missing values in each.
 */
export interface ColumnTypes {
  /** A whole number of at least 32 bits: the tables' ids and counts. */
  integer: string;
  /** A whole number of 64 bits. */
  bigint: string;
  /** A double. */
  double: string;
  /** Text. */
  text: string;
  /**
   * Short text, up to 20 characters, in the collation a table gets where
   * none is named: the cost test's ordinary tables. `text` where that is
   * the same.
   */
  shortText: string;
  /** Text the engine keeps as a key of its rows where it has such (InfluxDB's tags); else text. */
  tag: string;
  /** True or false, as the engine stores it. */
  boolean: string;
  /** A calendar day. */
  date: string;
  /** A calendar day of the widest range the engine holds. */
  wideDate: string;
  /** An instant, to the millisecond. */
  instant: string;
  /**
   * An instant in the type the engine's tables most often hold one, to the
   * second where that is so: the fixture's `orders.created_at`.
   */
  commonInstant: string;
  /** A wall-clock date and time, to the millisecond. */
  local: string;
  /**
   * An instant of the widest range the engine holds, to the millisecond:
   * `instant`, or a type holding the instant's UTC reading where that one
   * ends sooner.
   */
  wideInstant: string;
}

/** An engine's exact decimals. */
export interface Decimals {
  /** The type of `precision` digits, `scale` of them after the point. */
  type(precision: number, scale: number): string;
  /** The most digits a decimal may have. */
  most: number;
  /** The most digits after the point. */
  places: number;
  /**
   * Why its decimals are not kept exactly (SQLite keeps a `DECIMAL`
   * column's values as whole numbers or doubles); absent where they are.
   */
  inexact?: string | undefined;
}

/** A number type, tested at its extremes. */
export interface NumberType {
  sql: string;
  kind: "int" | "decimal" | "float";
  min: string;
  max: string;
  /** Wider than 64 bits: a dialect may refuse to compute with it. */
  wide?: boolean;
}

/** A whole number type of `bits`, signed or not. */
export const int = (sql: string, bits: number, signed: boolean): NumberType => ({
  sql,
  kind: "int",
  min: signed ? (-(2n ** BigInt(bits - 1))).toString() : "0",
  max: (signed ? 2n ** BigInt(bits - 1) - 1n : 2n ** BigInt(bits) - 1n).toString(),
  wide: bits > 64,
});

/** A decimal type of `precision` digits, `scale` after the point. */
export const decimal = (sql: string, precision: number, scale: number): NumberType => {
  const nines = "9".repeat(precision);
  const max =
    scale === 0 ? nines : `${nines.slice(0, precision - scale)}.${nines.slice(precision - scale)}`;
  return { sql, kind: "decimal", min: `-${max}`, max };
};

/** The largest single and double. */
export const FLOAT32 = "3.4028234663852886e38";
export const FLOAT64 = "1.7976931348623157e308";

/** A floating-point type whose largest value is `max`. */
export const float = (sql: string, max: string): NumberType => ({
  sql,
  kind: "float",
  min: `-${max}`,
  max,
});

/** How an engine writes doubles that are not finite as constants of its SQL. */
export interface NonFinite {
  infinity: string;
  negativeInfinity: string;
  /** Not a number; `Lacking` where the engine stores it as missing (SQLite). */
  nan: string | Lacking;
}

/** Rows of whole numbers, as an engine's SQL makes them. */
export interface Sequence {
  /** A `WITH` clause the `SELECT` of the rows starts with, where they need one. */
  with?: string | undefined;
  /** What the statement selects from. */
  from: string;
  /** The column of the numbers. */
  n: string;
}

/**
 * How an engine differs from the common answer, each difference with its
 * reason, read by the tests whose answers it changes. A test that finds
 * one of these skips the cases it does not apply to, saying why.
 */
export interface Differences {
  /**
   * Duplicate aliases are refused altogether, allowed only for the same
   * expression, or renamed in a statement's result (the second `x` is
   * reported as `x_1`).
   */
  duplicateNames?: "same" | "refused" | "renamed";
  /**
   * Why the engine's tables, columns, and outputs take only names of
   * letters, digits, and a few signs, where they do: the tests of names
   * with quotes, dots, and semicolons in them then make none on it.
   */
  plainNames?: string | undefined;
  /** The most characters of a name Novi writes, where the dialect refuses a longer one before it is sent; with why. */
  longestName?: { characters: number; why: string } | undefined;
  /**
   * The functions of the registry the engine is expected to lack: the
   * registry's function and why. `supportedFunctions` must leave out
   * exactly these.
   */
  lacks?: Readonly<Record<string, string>> | undefined;
  /**
   * The types the engine is expected not to compute a function of, though
   * it has the function: by the registry's function, the types of its first
   * argument and why. `Dialect.withheld` must name exactly these.
   */
  withholds?: Readonly<Record<string, { types: readonly BaseType[]; why: string }>> | undefined;
  /**
   * Why the engine's tables have no key its driver reports, where they
   * have none: a sort key, which it does not enforce, stands in.
   */
  keyless?: string | undefined;
  /**
   * Why a sum of 64-bit whole numbers past the widest of them is an answer
   * and not a failure, where it is: the engine computes it in a wider type.
   */
  widerWhole?: string | undefined;
  /**
   * Why a whole number whose width the driver did not report is not
   * computed with, where it is not: the engine's arithmetic wraps in a
   * type too narrow.
   */
  needsWidth?: string | undefined;
  /**
   * Where the engine rounds a double as it shows it, not as its shortest
   * decimal: the significant figures its exact value is cut to first, and why.
   */
  roundsShown?: { significant: number; why: string } | undefined;
  /**
   * Why a double nearer zero than the smallest normal one (2^-1022) is zero
   * where it is sent, and may come to zero in a quotient or a product computed
   * once for each group (`heldDouble`). One the engine computes for a row is
   * itself, stored or not.
   */
  normalDoubles?: string | undefined;
  /**
   * Why a variance or a standard deviation of doubles past the range fails
   * the question, as a running total does, where it is not missing.
   */
  varianceFails?: string | undefined;
  /**
   * Why a variance and a standard deviation are missing where a value is
   * past 2^440, though the variance itself is within a double's range.
   */
  varianceSquares?: string | undefined;
  /**
   * How the engine steps between two stored values for a median or a
   * percentile, where not as `a + f · (b - a)` at a position between them:
   * `weighted`, as `a · (1 - f) + b · f`, which leaves the range only where
   * the answer does; `always`, as `a + f · (b - a)` at a value's own
   * position too (`f` = 0), so missing where the next value is past the
   * range from it; `mean`, a median of two values as `(a + b) / 2`, and a
   * percentile between two different values from a quarter of the largest
   * double on missing. With why.
   */
  quantileStep?: { rule: "weighted" | "always" | "mean"; why: string } | undefined;
  /**
   * The calculations (`typed-vectors.test.ts`, by name) the dialect refuses
   * before they run on a number type of the engine's (`NumberType.sql`), as
   * past what the engine computes exactly; with why.
   */
  refusedNumbers?: { by: Readonly<Record<string, readonly string[]>>; why: string } | undefined;
  /**
   * The instants, in epoch milliseconds, both included, the engine's server
   * converts in a named zone, where not every one; with why. Outside it a
   * time read in a zone is missing.
   */
  zoneRange?: { range: readonly [number, number]; why: string } | undefined;
  /**
   * Zones whose changes of the clock the engine reads by a clock of its
   * own, not the zone database's; with why.
   */
  ownClock?: { zones: readonly string[]; why: string } | undefined;
  /**
   * The letters whose case the engine maps otherwise than the shared case
   * tables (`case.ts`, Unicode's simple mappings as the Node that runs the
   * tests has them): a character such that it, its lower case, or its upper
   * case by those tables matches `letters`, and no other; with why.
   */
  caseDiffers?: { letters: RegExp; why: string } | undefined;
  /**
   * How the engine differs from what `cost.test.ts` holds a question
   * to, by the question's name.
   */
  costs?: Readonly<Record<string, QuestionCost>> | undefined;
}

/** How an engine differs from what the cost test holds one question to; with why. */
export interface QuestionCost {
  /**
   * The ratio of its time to the plain statement's aimed at, where not the
   * budget: one for every instance, or by instance name. An engine the
   * tests only run on a stand-in has none, since a stand-in is not timed.
   */
  aim?: number | Readonly<Record<string, number>> | undefined;
  /** The most its text may be, as a multiple of the plain statement's, where not the budget. */
  text?: number | undefined;
  /** The tables its plan reads, where not as the test expects. */
  tables?: number | undefined;
  /** The aggregate states its plan keeps, where not as the test expects. */
  states?: number | undefined;
  /** The checks of a value for each row its plan shows, by design. */
  perRow?: number | undefined;
  /** What the engine's refusal of it before it runs says. */
  refused?: RegExp | undefined;
  /** Why a range of the question's column does not choose what the engine reads. */
  unnarrowed?: string | undefined;
  /** Why the numbers above are what they are. */
  why: string;
}

/** `value` as the engine takes it when it is sent: zero where it is nearer zero than its doubles go (`Differences.normalDoubles`). */
export const heldDouble = ({ differences }: EngineDescriptor, value: number): number =>
  differences.normalDoubles !== undefined && Math.abs(value) < 2 ** -1022 ? 0 : value;

/**
 * The doubles that are not finite an engine stores, as constants of its
 * SQL: none where its tables hold none.
 */
export function storedNonFinite(descriptor: EngineDescriptor): string[] {
  const { nonFinite } = descriptor;
  if (isLacking(nonFinite)) return [];
  const { infinity, negativeInfinity, nan } = nonFinite;
  return [infinity, negativeInfinity, ...(isLacking(nan) ? [] : [nan])];
}
