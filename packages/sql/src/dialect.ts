import type {
  BaseType,
  FieldOrigin,
  Join,
  KeyTypes,
  NativeSyntax,
  NoviError,
  RelationInfo,
  SessionNeeds,
  TemporalStorage,
  TextDeparture,
  TimeUnit,
  TransferCheck,
} from "@novi/core";
import {
  type Comparison,
  type ExpansionBuilder,
  type FunctionRegistry,
  type FunctionSupport,
  functionSupport,
  type JoinColumn,
  type ResolvedCall,
  type ResolvedExpr,
  type WithheldFunctions,
} from "@novi/query";
import { writerFor } from "./functions.ts";
import { type ParamKind, type RenderedSql, type RenderTarget, type Sql, sql } from "./sql.ts";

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

/**
 * A table's column read as text from a stored type that is not text
 * (`Dialect.storedText`), with what lets a comparison for one value still
 * compare the column as stored, so the engine can use its indexes and
 * order.
 */
export interface StoredText {
  /** The column as text; every operation but equality reads this. */
  sql: Sql;
  /** The column as it is stored. */
  column: Sql;
  /**
   * The stored column equal to text: true exactly when the column's text
   * equals it, and false, never an error, for text the stored type cannot
   * hold. Undefined where that cannot be written.
   */
  equals?: ((text: Sql) => Sql) | undefined;
  /**
   * Stored columns with the same key are equal exactly when their text is,
   * so a join or comparison of two of them compares them as stored.
   */
  key?: string | undefined;
}

/**
 * A column a data source stores read through an expression
 * (`Dialect.storedRead`): a double (or a decimal) that is infinite or not a
 * number read as missing, a number offered as true or false read as "not
 * zero", a date that names no day or is infinite read as missing, or a
 * blank in a column of numbers read as missing, for some: each as its
 * driver hands it over. Every operation reads `sql`;
 * a comparison with a constant compares the column as stored where
 * `compare` or `present` says how, so the engine can still use its
 * indexes, sort keys, and zone maps.
 */
export interface StoredRead {
  /** The column as read. */
  sql: Sql;
  /** The column as stored. */
  column: Sql;
  /**
   * The stored column compared with a constant: true exactly when the
   * column as read compares so with it, and never an error. Undefined where
   * that cannot be written; the column as read is compared then.
   */
  compare?: ((operator: Comparison, constant: Compiled) => Sql) | undefined;
  /**
   * Whether the stored column equals a constant exactly when the column as
   * read does, so a list of constants is compared with it as stored.
   */
  equalsAsStored?: boolean | undefined;
  /**
   * Stored columns read with the same key are equal exactly when they are
   * as read, so a join or comparison of two of them compares the stored
   * columns.
   */
  key?: string | undefined;
  /**
   * A condition on the stored column that holds exactly where the column as
   * read is present. A comparison of a time column as stored with a
   * constant (`TimeDialect.ordered`), which `compare` does not write, and an
   * equality of two columns compared as stored (`key`), hold only where it
   * does too.
   */
  present?: Sql | undefined;
  /**
   * Where `present` is given: a condition on the stored column that holds
   * exactly where the column as read is missing, written as the engine's
   * index or sort key reads it (ranges of the column where it can be), so a
   * read of the rows it holds apart is served as `present`'s is.
   */
  absent?: Sql | undefined;
  /**
   * Whether every stored value from the day `from` to the day `to`
   * (`YYYY-MM-DD`, both included; either open) is present, so a range of
   * dates between them needs no `present` beside it. Undefined: a range
   * always takes it, once.
   */
  presentBetween?: ((from: string | undefined, to: string | undefined) => boolean) | undefined;
  /**
   * Set where `sql` may be an infinity or not a number, as the stored
   * column is (a double, or a decimal that holds them, as
   * PostgreSQL's `numeric` does): the compiler makes it missing
   * (`Dialect.finite`) only where it is used in a way that would tell such
   * a value from missing (`Compiled.nonFinite`).
   */
  nonFinite?: boolean | undefined;
}

/** What is known of a stored column a dialect says how to read (`Dialect.storedRead`). */
export interface StoredFacts {
  baseType: BaseType;
  /** The type as the database names it, where known. */
  databaseType: string | undefined;
  /**
   * Set where no value of the column stands for a missing one: a column of
   * the table's enforced primary key, whose every value names a row, or a
   * SQL question's whose values the statement checks as it reads them
   * (`NativeColumns.checkValue`).
   */
  complete?: boolean | undefined;
}

/**
 * How to tell a time that reads as one from one that is there and reads as
 * blank (`Compiled.present`).
 */
export interface Presence {
  /** The column the time is kept in, as it is stored or as a select passed it on. */
  column: Sql;
  /**
   * The test of a column that holds what `column` does: true exactly where
   * its value reads, and false or missing where it reads as blank.
   * Undefined where whatever is there reads.
   */
  test: (column: Sql) => Sql | undefined;
  /** `Dialect.keyAbsent` of a column that holds what `column` does, where the dialect says it. */
  absent?: ((column: Sql) => Sql | undefined) | undefined;
}

/** A constant of a list bound as one value (`Dialect.bindList`), and the kind it is bound as. */
export interface ListChoice {
  value: string | number | boolean;
  kind: ParamKind;
}

/** What is known of the value a list's constants are compared with (`Dialect.bindList`). */
export interface ListSubject {
  type: BaseType;
  /** The type as the database names it, where it is a stored column of a known type. */
  databaseType?: string | undefined;
}

/** What the values of a column are (`Dialect.readKinds`). */
export const VALUE_KINDS = ["text", "number", "binary"] as const;
export type ValueKind = (typeof VALUE_KINDS)[number];

/** A table as a listing gives it, for `Dialect.readKinds`. */
export interface KindsTable {
  schema: string | null;
  name: string;
  kind: string;
  /** All its columns; `primaryKey` where they are its key, which no two rows share and none lacks. */
  columns: readonly { name: string; primaryKey: boolean }[];
  /** The columns the engine keeps it sorted by, in order; empty where it has none. */
  sortKey: readonly string[];
}

/** An expression written for a dialect, with what the compiler knows of its value. */
export interface Compiled {
  /** An unconverted column carried through a subquery solely for a join. */
  keyValue?: Sql | undefined;
  sql: Sql;
  type: BaseType;
  /** For dates and times: what the SQL value is. */
  time?: TimeRep | undefined;
  /**
   * For a wall-clock reading Novi computed, what is known of it on a zone
   * that skips readings. `shown`: a reading the zone shows, never one it
   * skips, so it is read as it is, and its order is its instants' order.
   * `ordered`: perhaps one it skips, but in its instants' order: the first
   * reading of a bucket (`time-bucket`), since every reading in a bucket
   * follows it and precedes the next bucket's. A bucket's first reading
   * stands for the bucket's first moment (`clockStart` of `@novi/core`),
   * which for one the clock skips is the change that skips it, and is read
   * as that moment wherever it is used (`TimeOps.toInstant`).
   */
  reading?: "shown" | "ordered" | undefined;
  /**
   * For a table's column read as it is stored: how it stores times and the
   * column itself, so a comparison with a constant can compare the column
   * directly (and use an index) instead of converting every row.
   */
  stored?: { storage: TemporalStorage; column: Sql } | undefined;
  /**
   * For a time whose column may hold one no result shows: how to tell
   * (`Presence`). Set wherever `sql` may still give such a time, a bucket
   * made from one included, and read through `compile/presence.ts` by what
   * tells a missing value from one that is there.
   */
  present?: Presence | undefined;
  /**
   * The type as the database names it, where known: a table's column read
   * as it is stored (`ColumnInfo.databaseType`), or a dialect's own result
   * that names its type. Only the dialect reads it.
   */
  databaseType?: string | undefined;
  /**
   * For an exact number a dialect computed: the most digits it may have,
   * and how many of them follow the point, so arithmetic on it can be done
   * in a type that holds every result. Only the dialect reads it.
   */
  digits?: { precision: number; scale: number } | undefined;
  /**
   * For a number read from the database whose type it did not report: how
   * wide it may be is not known, so a dialect that must know to compute
   * exactly refuses to compute with it rather than assume a width.
   */
  widthUnknown?: boolean | undefined;
  /**
   * For a table's column read as text from a stored type that is not
   * text (`Dialect.storedText`): the column as stored, and how to compare
   * it as stored.
   */
  storedText?: StoredText | undefined;
  /** A column read through an expression (`Dialect.storedRead`), and how to compare it as stored. */
  storedRead?: StoredRead | undefined;
  /** For a constant: its value, so writers can work on it before binding (a `LIKE` pattern). */
  literal?:
    | {
        value: string | number | boolean | null;
        as?: "date" | "datetime" | "number" | undefined;
      }
    | undefined;
  /**
   * For a time truncated to a unit (`time-bucket`): the unit and the time
   * truncated, so a comparison with a constant can be a range of that time.
   * A bucket read from the step that made it carries its unit alone: it is
   * compared as it is, by its first reading.
   */
  bucket?: { unit: TimeUnit; of?: Compiled | undefined } | undefined;
  /**
   * For a number put in bins (`bin`): the bins and the number, for the same
   * reason, and whether the bins were found exactly (a whole or exact number
   * in whole-number bins) rather than in doubles.
   */
  binned?: { width: number; origin: number; of: Compiled; exact: boolean } | undefined;
  /**
   * For an output of a SQL question whose values are of no one kind known
   * (`NativeColumns.checkValue` cannot vouch for them): which SQL question of
   * the statement and which of its outputs. Its values pass from step to step
   * and into the answer as they are. The first use that needs a kind (a sum, a
   * comparison, a bin) checks them, and so refuses them in words.
   */
  mixed?: { source: number; index: number } | undefined;
  /** For a condition: set when its SQL is never missing (true or false for every row). */
  definite?: boolean | undefined;
  /**
   * For a true or false: set where its SQL is a predicate (a comparison, an
   * `IS NULL`, several joined), not a value (a column, a parameter, a
   * `CASE`). Only an engine that keeps the two apart reads it
   * (`Dialect.truth`).
   */
  condition?: boolean | undefined;
  /**
   * For a double: set where its SQL may be an infinity or not a number (a
   * stored double read as it is stored, a result of arithmetic on an engine
   * that holds infinity, an aggregate of either). By the rules such a value
   * is missing; the compiler passes it through `Dialect.finite` where it is
   * shown, passed to the next step, compared, grouped, sorted, or given to a
   * function that would tell it from missing, and leaves it as it is where
   * arithmetic and the aggregates that carry it on read it, so the engine
   * computes ordinary values with its own operators.
   */
  nonFinite?: boolean | undefined;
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
  /**
   * Whether the call is computed once for each group, over the aggregates
   * of a step (the select around the one that groups), rather than for
   * each row: a writer may afford an exact guard there that it could not
   * afford on every row.
   */
  perGroup: boolean;
  /**
   * Whether an aggregate here is over a group of the step's groupings,
   * which holds at least one row; false for one over a whole step, which
   * may hold none.
   */
  inGroups: boolean;
  /** Records that the dialect cannot write this call (a diagnostic) and gives a placeholder. */
  unsupported(message: string): Compiled;
}

/** Writes one registry function for a dialect. */
export type FunctionWriter = (context: CallContext) => Compiled;

/** A dialect's formula for a call (`Dialect.expansions`), or undefined to write the call. */
export type DialectExpansion = (
  call: ResolvedCall,
  build: ExpansionBuilder,
) => ResolvedExpr | undefined;

/** Where a needle must be found in text. */
export type TextMatch = "contains" | "starts" | "ends";

export type { Comparison };

/** Conversions and comparisons of times, shared by every dialect. */
export interface TimeOps {
  /** The value as an instant. */
  toInstant(value: Compiled): Sql;
  /** The value as wall-clock time in the report zone, a reading the zone shows. */
  toReportLocal(value: Compiled): Sql;
  /** A reading of the report zone's clock as the one its instant shows (R2). */
  shown(local: Sql): Sql;
  /**
   * Two times compared: a date and time with a date by its day in the
   * report zone, a bucket by the range of times it holds. A stored column
   * compared with a constant is compared as it is stored where its storage
   * is ordered (`TimeDialect.ordered`). Missing when either is missing.
   */
  compare(operator: Comparison, left: Compiled, right: Compiled): Sql;
  /**
   * A time from one time constant up to another (`from <= value < to`): as
   * two comparisons, but written as one range, so what a range of a stored
   * column needs beside it is written once.
   */
  between(value: Compiled, from: Compiled, to: Compiled): Sql;
  /**
   * The value as one whose order is its time order, for sorting and for the
   * smallest and largest: itself, or, for wall-clock readings on a zone
   * that skips some, its instant.
   */
  sortable(value: Compiled): Compiled;
  /**
   * Where `compare("=", value, constant)` is a stored column equal to one
   * bound value (a time constant against a column compared as stored, away
   * from clock changes): that value and its kind, so a list of such
   * constants can be bound as one (`Dialect.bindList`) and compared with
   * `stored.column`; `none` where no stored value equals the constant;
   * undefined where the comparison is written otherwise.
   */
  storedEqual(value: Compiled, constant: Compiled): ListChoice | "none" | undefined;
  /**
   * The value moved by whole days or months on the report zone's clock, as
   * an instant, where the dialect does it in one call
   * (`TimeDialect.moveInstant`); undefined where it does not.
   */
  moveInstant(value: Compiled, amount: Sql, unit: "day" | "month"): Sql | undefined;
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

/** What `TimeDialect.read` needs to know of a column besides how it stores times. */
export interface ReadContext {
  /** The zone a date and time without a zone is read in. */
  sourceZone: string;
  /** Whether the column holds days or dates and times. */
  type: "date" | "datetime";
  /** The column's type as the driver names it, where it is known. */
  databaseType?: string | undefined;
}

/**
 * The time primitives a dialect implements. Everything else about time
 * (buckets in the report zone, parts, differences, comparisons) is built on
 * these by the compiler.
 *
 * Every primitive gives missing for a missing input. Wall-clock times read
 * as instants follow one rule (`fromLocal`): a reading the zone shows twice
 * is its first occurrence, and one it skips is read with the offset before
 * the change (02:30 on a night clocks go from 02:00 to 03:00 is 03:30).
 */
/**
 * A dialect's comparison of text by its bytes (`Dialect.textBytes`).
 * `order` gives text, a column's or bound text, as a value that sorts and
 * compares by the bytes of its UTF-8 text: two values of it are equal
 * exactly when the texts are the same. Where the text a column's value is
 * compared as differs from the value as the driver reads it (PostgreSQL's
 * `char(n)`, read with its trailing blanks and cast to text without them),
 * `text` gives that text, which a window reads beside the column and a
 * place holds; where absent, a place holds the column's value, and
 * `order` of it bound as text compares as `order` of the column does.
 */
export interface TextBytes {
  order(text: Sql): Sql;
  text?: ((value: Sql) => Sql) | undefined;
}

/** A dialect's exact text of a time and its reading back (`TimeDialect.exactTime`). */
export interface ExactTime {
  write(value: Compiled): Sql;
  read(text: string, value: Compiled): Sql;
}

export interface TimeDialect {
  /**
   * A column as it is stored, as a time value. `iso-text` is read value by
   * value: for dates and times, text with `Z` or an offset is that instant
   * and text without one a reading of `context.sourceZone`'s clock, so the
   * result is an instant; for dates, the day the text starts with. Text out
   * of the grammar (see `ISO_LOCAL` and `ISO_ZONED`) is missing.
   */
  read(column: Sql, storage: TemporalStorage, context: ReadContext): { sql: Sql; time: TimeRep };
  /**
   * The storage kinds whose columns, compared as stored with a constant of
   * their own kind (a `timestamptz`, a `timestamp`, a `date`, a number of
   * seconds), compare in time order. A filter comparing such a column with
   * constants is a comparison of the column itself, which an index, a
   * partition, or a sort key can serve. Others are converted to instants
   * before they are compared.
   */
  ordered: ReadonlySet<TemporalStorage>;
  /** All ordered storage kinds are readable between two bounds within
   * years 1–9999. A dynamic storage class may need checking even there. */
  readableWithinCalendar?: true;
  /**
   * How an instant is bound to compare with a column of `databaseType`
   * stored as instants: `local` binds its UTC reading, for a type without
   * a zone, so the engine compares the column as it is stored rather than
   * convert it. `instant` where absent.
   */
  instantAs?: ((databaseType: string) => "instant" | "local") | undefined;
  /**
   * Whether a column of `databaseType` stored as instants or as wall-clock
   * readings holds them finer than milliseconds (PostgreSQL's microseconds,
   * InfluxDB's nanoseconds), which Novi carries cut to the millisecond. A
   * comparison of such a column as stored with an instant then compares the
   * millisecond the instant names, the time a person was shown: `= t` is
   * the range from `t` to the next millisecond, so a click on a shown time
   * selects the rows it stands for (`fine-times.test.ts`). True is never
   * wrong, only a range where an equality would do, so a column whose type
   * is not known is compared so too; null where no column is compared as
   * stored, or none holds such times.
   */
  finerThanMilliseconds: ((databaseType: string) => boolean) | null;
  /**
   * An instant as the engine compares it with a column stored as instants
   * of `databaseType`, where a bound instant (`ParamKind` `instant`) is of
   * another type than the column and the engine would convert one to the
   * other, wrongly past the narrower one's range and without an error
   * (InfluxDB's nanosecond column beside its millisecond constants):
   * `before` or `after` where the instant lies past every value the column
   * can hold, so the comparison is decided without a constant. Null where
   * a bound instant is compared as it is.
   */
  storedInstant:
    | ((at: number, databaseType: string | undefined) => Sql | "before" | "after")
    | null;
  /**
   * The same for a column of wall-clock readings: a reading (epoch
   * milliseconds, read as if on UTC) as the engine compares it with a
   * column of `databaseType`, where a bound reading (`ParamKind` `local`)
   * would not compare with the column as Novi reads it. T-SQL's `datetime`
   * holds three-hundredths of a second, read to the nearest millisecond:
   * the first one read as the constant or later is what the column is
   * compared with. Absent where a bound reading is compared as it is.
   */
  storedReading?:
    | ((reading: number, databaseType: string | undefined) => Sql | "before" | "after")
    | undefined;
  /**
   * A time or a date as the engine holds it, written as text that reads
   * back as the same value, so a place in a table's reading stands exactly
   * at a time the engine may hold finer than the millisecond it is shown to,
   * and at a day a browser's calendar may name otherwise (one before
   * Christ) (`Place` of `@novi/query`). `write` gives `value` as text; `read` gives text
   * `write` gave as a value of `value`'s own kind, which `value` compares
   * with as with itself. `value` is a time as an order sorts it
   * (`TimeOps.sortable`): its `databaseType` is set only where it is the
   * column itself. Null where the engine cannot give a time back exactly:
   * a place then stops at a time and counts the rows that share it.
   */
  exactTime: ExactTime | null;
  /**
   * Where a conversion with a zone other than UTC holds only a range of
   * instants (MySQL's and MariaDB's `CONVERT_TZ`, InfluxDB's zone data),
   * so a time outside it reads as missing wherever such a zone reads it.
   * `surely` is a span every server of the engine converts (epoch
   * milliseconds, both ends included; the first `-Infinity` where every
   * instant before the second converts); `from` (included) and `to` (not included) are the range as
   * the server running the statement has it, instants written as the
   * engine compares them with a column stored as instants, and `readings`
   * the same range as readings of a zone's clock, for a column of
   * wall-clock times there. A filter on a time's bucket or day rewritten to
   * a range of the stored column keeps them as bounds on the column where
   * its range reaches outside `surely`, so it selects exactly the rows
   * whose bucket is shown; and a bucket that holds `surely`'s first
   * instant but starts before it keeps the first moment core works out for
   * it, where the engine would read it as missing. Null where every instant
   * converts.
   */
  zoneRange: {
    surely: readonly [number, number];
    /**
     * Whether no server converts more than `surely`, so a condition all
     * of whose instants lie outside it holds nowhere and is written as
     * false, never as an empty range of the stored column (InfluxDB
     * refuses a statement with one).
     */
    exact?: boolean | undefined;
    from: Sql;
    to: Sql;
    readings(zone: string): { from: Sql; to: Sql };
  } | null;
  /** An instant as wall-clock time in `zone`. */
  toLocal(instant: Sql, zone: string): Sql;
  /** Wall-clock time in `zone` as an instant, by the rule in the interface's comment. */
  fromLocal(local: Sql, zone: string): Sql;
  /**
   * The reading `zone`'s clock shows at the instant `local` stands for
   * (`fromLocal`): a reading the zone skips moves past the change, and any
   * other stays as it is. `toLocal(fromLocal(local))` where absent; a
   * dialect gives it when it can write it with `local` once, so that times
   * computed from times grow by a step, not a multiple, a calculation.
   */
  shownLocal?: ((local: Sql, zone: string) => Sql) | undefined;
  /**
   * The reading `to`'s clock shows at the instant a reading of `from`'s
   * clock stands for, neither of them UTC:
   * `toLocal(fromLocal(local, from), to)` where absent; a dialect gives it
   * when it can write it in one step.
   */
  betweenZones?: ((local: Sql, from: string, to: string) => Sql) | undefined;
  /**
   * The first moment of the bucket whose first reading on `zone`'s clock is
   * `label` (R3), and the reading the clock shows then: the reading's own
   * instant and itself, or where the zone skips the reading part of the way
   * into a change, the change and the reading after it. `label` starts a
   * minute, an hour, a day, or longer. Worked out from the conversions
   * above where absent, each read several times; a dialect gives them when
   * it can write each in one step.
   */
  bucketStart?:
    | { at(label: Sql, zone: string): Sql; shown(label: Sql, zone: string): Sql }
    | undefined;
  /** A calendar day as wall-clock time at its midnight. */
  dateToLocal(date: Sql): Sql;
  /** The calendar day of a wall-clock time. */
  localToDate(local: Sql): Sql;
  /** Wall-clock time truncated to the start of its unit; weeks start on `weekStart` (0 for Sunday). */
  truncate(local: Sql, unit: TimeUnit, weekStart: Sql): Sql;
  /** A part of a wall-clock time as a whole number; `dow` counts from 0 for Sunday. */
  part(local: Sql, part: ClockPart): Sql;
  /**
   * Wall-clock time moved by whole days or months: the reading moves and
   * the rest of it is kept (a month on, the day is clamped to the month's
   * last). Missing when `amount` is missing.
   */
  addLocal(local: Sql, amount: Sql, unit: "day" | "month"): Sql;
  /**
   * An instant moved by whole days or months on `zone`'s clock, the
   * reading it lands on read as `fromLocal` reads it, in one call where the
   * engine has one: `fromLocal(addLocal(toLocal(instant)))` is three, and
   * where each is a function Novi gives the engine, most of a move's cost.
   * Undefined to have the three composed. Missing when `amount` is missing.
   */
  moveInstant?:
    | ((instant: Sql, amount: Sql, unit: "day" | "month", zone: string) => Sql | undefined)
    | undefined;
  /** An instant moved by whole minutes. Missing when `minutes` is missing. */
  addMinutes(instant: Sql, minutes: Sql): Sql;
  /** Seconds since 1970: of an instant, or of a wall-clock time read as if on UTC. */
  epochSeconds(value: Sql, kind: "instant" | "local"): Sql;
  /** Whole epoch milliseconds of an instant, rounded down even before 1970. */
  epochMilliseconds(instant: Sql): Sql;
  /** The current instant. */
  now(): Sql;
  /** How a time value is handed to the driver in the final select list. */
  output(value: Sql, time: TimeRep): Sql;
}

/** A SQL engine's dialect. */
export interface Dialect extends RenderTarget {
  /** Exhaustive groups of stored types the engine can match exactly. */
  keyTypes: KeyTypes;
  /** Per-value checks for input keys. A projection can preserve evidence
   * that the source would discard before its driver sees the value. */
  transferChecks?: Readonly<
    Record<string, TransferCheck & { project?(shown: Sql, stored: Sql): Sql }>
  >;
  /** Additional proof of the live column types, where the engine can still use a key index. */
  keyGuard?: (
    left: Sql,
    right: Sql,
    field: { baseType: BaseType; databaseType: string | null },
    key: { baseType: BaseType; databaseType: string | null },
    origin?: FieldOrigin,
  ) => Sql | undefined;
  /** Whether a stored value survives its field’s reader, separately for each end. */
  keyPresent?: (
    value: Sql,
    column: JoinColumn,
    settings: TimeSettings,
    side: "reference" | "target",
    /** On the target only, the reference whose reading is also checked. */
    reference?: JoinColumn,
  ) => Sql | undefined;
  /**
   * Where an index gives a column of times in order, so a summary by it,
   * alone or beside other values, can stop at its limit: a condition that is
   * true exactly where `keyPresent` or the column's reader takes the value as
   * missing, a null included, and false (never missing) elsewhere, written
   * as ranges of the bare column for that index to serve. The engine must
   * sort by the alias of a grouping. Undefined elsewhere
   * (`QueryCompiler.firstGroups`, and `eitherWay` for a summary a later
   * step limits).
   */
  keyAbsent?: (value: Sql, column: JoinColumn, settings: TimeSettings) => Sql | undefined;
  /** An exact comparison that keeps an implicit conversion off the target key. */
  keyEquality?: (left: Sql, right: Sql, field: BaseType, key: BaseType) => Sql | undefined;
  /** Exact equality where the order by bytes is unnecessary or unavailable. */
  keyText?: (field: Sql, key: Sql, fieldType: string, keyType: string) => Sql;
  /** Its id, as drivers name it (`postgres`, `sqlite`). */
  id: string;
  displayName: string;
  /** The most parameters one statement may bind. More is refused with a clear error. */
  maxParams: number;
  /**
   * Text after a subquery's last clause that keeps the engine's planner from
   * merging it into the query around it, such as PostgreSQL's `OFFSET 0`.
   * Custom columns built on each other are computed one level per subquery;
   * merged back, a planner copies each definition into every use and its
   * work doubles at each level. Null where the engine computes a
   * subquery's columns once without one.
   */
  fence: string | null;
  /**
   * Whether the engine's planner may merge a subquery into the query around
   * it, copying each of its columns into each use, and no `fence` stops it.
   * A statement whose size so copied passes `MAX_MERGED_SIZE` is refused
   * before it runs; what `heldValue` holds is counted once.
   */
  mergesSubqueries: boolean;
  /** The longest list one `IN` holds; longer lists are split into several joined by `OR`. */
  maxInList: number;
  /**
   * The constants a value is compared with (`in`, `not-in`) bound as one
   * value, where the engine takes a list as one parameter: so a list of any
   * length binds one value, and `maxParams` counts it once. Given the
   * constants (none missing: the compiler keeps Novi's rule for a missing
   * one) and what is known of the value they are compared with (for a
   * stored time, the column as stored), the list's fragment (`listParam`),
   * why it is refused (past what one value may hold), or undefined to bind
   * each constant as its own. The list matches what comparing the value
   * with each constant would: a constant that cannot be a value of the
   * value's type matches nothing, and is left out where the engine would
   * otherwise read it as another value.
   */
  bindList?:
    | ((
        choices: readonly ListChoice[],
        subject: ListSubject,
      ) => Sql | { refused: string } | undefined)
    | undefined;
  /**
   * The longest statement text, in UTF-8 bytes, where the engine's
   * transport limits it below `MAX_STATEMENT_SIZE`. A longer one is refused
   * before it is sent. Null where nothing but `MAX_STATEMENT_SIZE` limits it.
   */
  maxStatementBytes: number | null;
  /** The join strategies it can write. */
  joinStrategies: ReadonlySet<Join["strategy"]>;
  /**
   * Where the engine may judge text otherwise than the rules every engine
   * shares (core's `TextDeparture`). A filter of a question over several
   * data sources that reads such text does not move into an input on this
   * engine (`plan`); one the combining engine declares moves nowhere.
   */
  departures: ReadonlySet<TextDeparture>;
  /** The registry functions it writes itself; others are written through their expansions, or unsupported. */
  functions: Readonly<Record<string, FunctionWriter>>;
  /**
   * The types the engine cannot compute a function of, or not by the rules
   * every engine shares, by the function's name: the types of its first
   * argument. Such a call is offered nowhere, and refused where a question
   * holds one. Absent where every function is computed of all it takes.
   */
  withheld?: WithheldFunctions | undefined;
  time: TimeDialect;
  /**
   * Aggregates the engine cannot compute together in one step of a
   * question: given the registry names of every aggregate a step computes,
   * two that cannot be asked together, or undefined. The step is refused
   * before it runs, naming the two measures. Null where any can be.
   */
  aggregateConflict:
    | ((functions: ReadonlySet<string>) => readonly [string, string] | undefined)
    | null;
  /**
   * A sort key with missing values last, in either direction. `present`
   * where the key is a column of a table's primary key: an engine whose
   * primary keys hold no missing value need not sort by its being missing
   * first, and can then read an index in order.
   */
  orderKey(value: Sql, direction: "asc" | "desc", present?: boolean): Sql;
  /**
   * How `ORDER BY` refers to a column of the select: by its alias, or by
   * its expression (a grouping's being the one the statement groups by,
   * which the engine must accept there), for an engine where an alias
   * inside an expression there names a column of the input with the same
   * name first (`orderKey` writes one, `(c0 IS NULL)`), or that refuses an
   * aggregate's alias there.
   */
  orderByOutputs: "alias" | "expression";
  /**
   * A sort key (`orderKey`) that is a grouping of the select it sorts, by
   * its expression `value` and the output's own `name`, for an engine that
   * does not see the expression a statement groups by when it is written
   * again in `ORDER BY` inside a larger one or with a bound value in it
   * (MySQL). `name` may only stand alone. Null, or left out, where
   * `orderKey` serves: an engine that refuses it there fails every sorted
   * summary of the shared tests.
   */
  groupingKey?: ((value: Sql, name: Sql, direction: "asc" | "desc") => Sql) | null;
  /**
   * Where `ORDER BY` reads a sort key that is not a column of the select
   * (a column of the input, a time sorted by its instant): in the same
   * select, or (`subquery`) as an extra column of a select of its own,
   * which the statement sorts by and leaves out. `subquery` is for an
   * engine that finds an output's name ambiguous beside a column of the
   * input with that name which it sorts by but does not output
   * (DataFusion: `SELECT CAST(t2.c0 AS VARCHAR) AS c0 … ORDER BY t2.c0`).
   * With `always`, a statement that sorts always does so in a select of its
   * own, by the names of the columns of the one it reads: for an engine
   * that reads an output's name in `ORDER BY` only where it stands alone,
   * and takes no constant and no key twice there (T-SQL).
   */
  orderByInputs: "select" | "subquery" | "always";
  /**
   * Whether the engine names a value for the rest of a select with
   * `CROSS APPLY (SELECT …)` after its input (T-SQL). A step then groups by
   * names given so, since such an engine takes no position in `GROUP BY`,
   * nor an expression that reads no column; and a value a writer marks as
   * computed once (`once` of `sql.ts`) is. Where absent, a step groups by
   * the positions of its select's columns (`GROUP BY 1, 2`).
   */
  applies?: true | undefined;
  /**
   * An aggregate that gives the one value it is given, where the engine's
   * planner copies a value named by a `CROSS APPLY` into each place that
   * reads the name: a value to compute once is then named by an aggregate
   * over the one row that has it, which no planner takes apart. It is
   * computed for every row, also for one whose condition keeps it from what
   * reads the value, so one made of a call that `neverFails` does not name
   * is copied instead, and counted so.
   */
  heldValue?: ((value: Sql) => Sql) | undefined;
  /**
   * With `heldValue`: whether a call, as this dialect writes it, fails for
   * no values its arguments can have. What is not known not to fail is
   * said to.
   */
  neverFails?: ((context: CallContext) => boolean) | undefined;
  /**
   * For an engine whose catalog can name a type that says nothing of a
   * column's values (`IntrospectedColumn.typeAssumed`): a select that tells
   * what `columns` hold from the first `rows` rows of `table`. It gives one
   * row, with an output for each of `columns` in their order: `text` where
   * any value is text that is not blank, `number` where the others are
   * numbers, `binary` where they are nothing but binary, and missing where
   * no value tells. Which rows are the first does not depend on the table's
   * indexes. It binds nothing, so its text stands by itself.
   */
  readKinds?: ((table: KindsTable, columns: readonly string[], rows: number) => Sql) | undefined;
  /**
   * Whether `column` of a table is one `SELECT *` leaves out, as an
   * engine's pseudo-columns are. The rows a row policy allows are read
   * through `SELECT *`, so whoever reads a table under one is not offered
   * such a column; the policy's own condition reads the table itself and may
   * use it. Absent where `SELECT *` gives every column a driver lists.
   */
  outsideStar?: ((column: string) => boolean) | undefined;
  /**
   * A table's column offered as text whose stored type does not behave as
   * text in every operation (an enum sorts by its declaration, an address
   * by its bits, and the engine's text functions may refuse either), read
   * as text: sorting, smallest and largest, comparison, and every text
   * function then mean what they mean for text. Undefined where the stored
   * type behaves as text. `databaseType` is the column's, as the driver
   * reported it; only the dialect reads it.
   */
  storedText?: ((column: Sql, databaseType: string) => StoredText | undefined) | undefined;
  /**
   * For an engine that keeps bytes in a column of any type: whether a stored
   * value is bytes, never missing. A result shows such a value by its size
   * alone, in a column of text too.
   */
  isBytes?: ((column: Sql) => Sql) | undefined;
  /**
   * How a column a data source stores is read, where not as it is: given
   * the column and what Novi knows of it, an expression every operation
   * reads instead, and how a comparison with a constant still reads the
   * column as stored (`StoredRead`). Asked on every path a stored column is
   * read: a table's column, a hand-written question's, a saved question's,
   * a field filter's, and each select that passes the column on. A time
   * column is asked too, and `time.read` then reads the column as read.
   * Undefined where the column is read as it is.
   */
  storedRead?: ((column: Sql, stored: StoredFacts) => StoredRead | undefined) | undefined;
  /**
   * A number made missing where it is infinite or not a number: a double,
   * or a decimal that may hold one (`StoredRead.nonFinite`), which it must
   * not compare with a double's infinity. By the rules a value past a
   * double's range is missing; the compiler passes a
   * value that may be one (`Compiled.nonFinite`) through this where it is
   * used, not at every step of arithmetic.
   */
  finite(value: Sql): Sql;
  /**
   * What the engine's double arithmetic gives for a result past a double's
   * range: `infinity` (and not a number), which the compiler makes missing
   * where the value is used; `missing`, where the dialect writes every step
   * of arithmetic (`+`, `-`, `*`, `/`, `power`, `exp`, and `to-number`) with
   * functions of the engine's that give a missing value there (GoogleSQL's
   * `SAFE_ADD`), so no result needs a guard; or an `error`, which is then
   * the answer of a question computing one for a row (with the message for
   * a number too large, `NUMBER_OVERFLOW`). Arithmetic computed once for
   * each group is guarded on such an engine (`double`), so it is missing
   * there instead. An aggregate whose running total leaves the range may
   * still fail with that message where this is `missing` or `error`.
   */
  overflow: "infinity" | "missing" | "error";
  /**
   * A number as the engine's double, as a cast writes it, where `overflow`
   * is `error`: double arithmetic computed once for each group
   * (`CallContext.perGroup`) is then written through the exact guards of
   * `dialects/doubles.ts` (`guardedSum`, `guardedProduct`, `exactDivide`),
   * each operand made a double with this, so a result past the range is
   * missing and no step can fail. A step that groups is then written as two
   * selects, each aggregate computed once in the inner one, since the
   * guards repeat it (`compile/groups.ts`). Without `double`, a step that
   * groups is one select, and the engine must compute each distinct
   * aggregate in a select once.
   */
  double?: ((value: Sql) => Sql) | undefined;
  /**
   * Functions the dialect writes as a formula of other functions for some
   * calls, in place of its writer: given the call and a builder, the
   * formula, or undefined to write the call. An aggregate written so has
   * the aggregates of its formula computed in the select that groups, and
   * the rest once for each group in the select around it (an average as a
   * sum over a count, where the engine's own average fails on values far
   * apart).
   */
  expansions?: Readonly<Record<string, DialectExpansion>> | undefined;
  /**
   * True division for each row: a fraction even for whole numbers, and
   * missing when dividing by zero or by a divisor that is not finite (which
   * would make the quotient zero; `Compiled.nonFinite`). A quotient past a
   * double's range is the engine's (`overflow`).
   */
  divide(dividend: Compiled, divisor: Compiled): Sql;
  /**
   * True division the compiler knows needs no guard: by a divisor that is
   * never zero (a constant, or a count made missing where it is zero), with
   * a quotient it knows is in a double's range and not too small to hold (a
   * bin's edges, a scaled sum over its count). Absent where `divide` writes
   * no guard around the division, which is then used.
   */
  quotient?: ((dividend: Sql, divisor: Sql) => Sql) | undefined;
  /**
   * The engine's count that gives a whole number of 64 bits, by name, where
   * its `COUNT` is narrower and fails past what it holds.
   */
  count64?: string | undefined;
  /** Whole-number division of whole numbers, rounding toward zero. */
  intDivide(dividend: Sql, divisor: Sql): Sql;
  /**
   * The remainder of whole or exact numbers, with the dividend's sign, for
   * an engine without the `%` operator (GoogleSQL's `MOD`). `a % b` where
   * absent (`remainderOf`).
   */
  remainder?: ((dividend: Sql, divisor: Sql) => Sql) | undefined;
  /** A number rounded toward zero to a whole number. */
  truncate(value: Sql): Sql;
  /**
   * A double rounded down to a whole number, as a double, where the
   * engine's `FLOOR` of one gives a whole-number type instead, which a
   * large double does not fit and arithmetic on would overflow. `FLOOR`
   * where absent.
   */
  floor?: ((value: Sql) => Sql) | undefined;
  /** A number as a whole number of the type the engine's functions take for counts and positions. */
  toInteger(value: Sql): Sql;
  /**
   * Whether text contains, starts with, or ends with other text. Ignoring
   * case (unless `caseSensitive`) means comparing both after Unicode simple
   * case folding (see `FOLD_FROM` and `FOLD_TO`), whatever the database's
   * collation. `%` and `_` in the needle are matched as themselves (see
   * `likePattern`).
   */
  textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql;
  /**
   * A condition made true or false for every row: true where `condition`
   * holds, or with `negate` true where it does not hold or is missing. Null
   * where the engine takes `IS TRUE` and `IS NOT TRUE` anywhere, which the
   * compiler then writes; an engine that takes those only in a `WHERE`
   * clause writes them another way.
   */
  definite: ((condition: Sql, negate: boolean) => Sql) | null;
  /**
   * A text constant of a question built from parts, given its placeholder:
   * for an engine that compares a bare placeholder by the database's own
   * collation, the placeholder under the collation text is compared by.
   * The value of a tag in a question a person wrote stays bare, so their
   * SQL means what it says. Absent where a placeholder compares as the
   * dialect's text does.
   */
  textConstant?: ((placeholder: Sql) => Sql) | undefined;
  /**
   * How a predicate is made a value and a value a predicate, for an engine
   * whose predicates are not values (T-SQL: `SELECT a = b` is no true or
   * false, and `WHERE flag` no condition). The compiler writes each where
   * the other is needed (`Compiled.condition`). `value` is true where the
   * predicate holds and false where it does not or is missing; `condition`
   * holds where the value is true. Absent where the engine takes either
   * for the other.
   */
  truth?: { value(condition: Sql): Sql; condition(value: Sql): Sql } | undefined;
  /** Text joined, missing when any part is missing. */
  joinText(parts: readonly Sql[]): Sql;
  /** A value in the final select list: how the driver receives booleans and the like. */
  output(value: Compiled): Sql;
  /**
   * The row limit clause. `rows` is a checked whole number. The compiler
   * writes it through `limited` (`compile/window.ts`), so that `window` has
   * its say.
   */
  limit(rows: number): Sql;
  /**
   * The clause that skips `rows` rows, written after the limit clause
   * unless `offsetFirst`: how a table is read a window at a time. Null
   * where the engine has none; its tables then show their first rows only.
   */
  offset: ((rows: number) => Sql) | null;
  /**
   * How a select is limited, for an engine whose limit is not one clause at
   * its end (T-SQL: `SELECT TOP (n)`, and with rows skipped an `OFFSET …
   * FETCH` that needs an `ORDER BY` before it). `head` is written after
   * `SELECT`, or `SELECT DISTINCT`, and `tail` after the last clause, which
   * is an `ORDER BY` where `ordered`. Where absent, `limit` and `offset`
   * are written at the end.
   */
  window?: ((rows: number, skip: number, ordered: boolean) => RowWindow) | undefined;
  /**
   * Set where the engine's grammar takes the offset clause before the limit
   * clause and nowhere else (Trino's `OFFSET 20 LIMIT 10`).
   */
  offsetFirst?: true | undefined;
  /**
   * Whether the engine's text, as its columns hold it unless they say
   * otherwise, compares equal only when it is the same text (its order is
   * of bytes or code points, not a collation that sets case, accents, or
   * blanks aside): what a result tells a table of its equality
   * (`ResultSet.textEquality`). A column may still say otherwise (SQLite's
   * `COLLATE NOCASE`, PostgreSQL's `citext`), so a table's reading does not
   * rest on it (`textBytes`).
   */
  textOrderTotal: boolean;
  /**
   * How text is compared by its bytes, whatever a column's collation: what
   * breaks ties between rows of a table without a key that are alike as the
   * engine compares them but not the same text, so that rows Novi counts as
   * tied are those the database does (`ReadingKey.bytes` of `@novi/query`).
   * `own` where the engine compares text so always (no column has a
   * collation of its own); null where it cannot be written, so such a
   * table does not read on.
   */
  textBytes: TextBytes | "own" | null;
  /** Where a grouped text can be told apart even without a key order on stored bytes. */
  groupedText?: TextBytes;
  /**
   * The text that stands for a group of texts the engine takes for equal
   * though they are not the same (`departures`), where it would give any of
   * them: the same one for the group each time it is read, and equal to
   * each of its texts, so a filter for it finds them all. Undefined where
   * a group's texts are the same, or the engine's own choice stands.
   */
  groupName?: ((text: Sql) => Sql) | undefined;
  /**
   * Set where the engine holds a column of a decimal type as a double, or
   * a whole number of 64 bits (SQLite): a decimal read from it is the
   * value it held, so a table's place compares with that double rather
   * than its shortest digits, which name another number the engine may
   * not hold. Undefined where its decimals are exact.
   */
  doubleDecimals?: true | undefined;
  /**
   * The columns, in order, by which the engine reads a table's rows at no
   * more cost than in no order, from what its driver reports of the table
   * (its primary key's columns, `RelationInfo.sortKey`): the order the
   * engine keeps the rows in, or an index it reads in that order and stops
   * at a limit. Some rows of a table (`ResolvedStage.someRows`) are taken
   * in this order where it has one, so a table with such a key answers
   * with the same rows each time; elsewhere in none. Null where no order is
   * ever free.
   */
  freeOrder: ((table: RelationInfo) => readonly string[]) | null;
  /**
   * Set where the engine reads every row before `SELECT DISTINCT … LIMIT`
   * gives its first value: how many of a large table's rows a list of values
   * to filter by looks for enough of them in, before it reads the table.
   * The engine must compute a common table expression once where it is read
   * more than once, and not compute the part of a `UNION ALL` whose
   * condition reads none of its rows and is false.
   */
  valuesLook?: number | undefined;
  /** The engine's error as a Novi error, with a code and a message a person can act on. */
  mapError(error: unknown): NoviError;
  /**
   * How the engine's SQL writes strings, identifiers, comments, and
   * placeholders: what `@novi/query`'s template lexer reads native queries
   * with, here and, through the data source's description, in the app.
   */
  syntax: NativeSyntax;
  /** How a field filter's column is assumed to store times when its metadata is unknown. */
  defaultTemporalStorage: TemporalStorage;
  /**
   * What the dialect's SQL needs of every connection or statement beyond
   * the engine itself: functions to register (SQLite's, from
   * `SQLITE_FUNCTIONS` of `@novi/core`), settings its meaning depends on
   * (ClickHouse's). The server hands it to the engine's driver, which
   * applies exactly this. Empty when it needs nothing.
   */
  session: SessionNeeds;
  /**
   * How a native question's date-and-time column reads when a question is
   * built on it, from the type its driver reported (`QueryColumn.databaseType`):
   * the first entry whose pattern the type matches. A type no entry matches
   * is refused where such a column is read, naming the type: Novi never
   * guesses whether a type holds instants. Plain data, so the drivers'
   * tests hold every time type their fixtures report to it.
   */
  nativeTimes: readonly NativeTimeType[];
  /** How this engine reads the output of a SQL question embedded in another statement. */
  nativeColumns: NativeColumns;
}

/** The two parts of a select's row limit (`Dialect.window`). */
export interface RowWindow {
  /** What follows `SELECT`, or `SELECT DISTINCT`. */
  head: Sql;
  /** What follows the select's last clause. */
  tail: Sql;
}

/** How the engine identifies and describes an embedded statement's columns. */
export interface NativeColumns {
  /** How to read a quoted output without another output or a string taking its place. */
  reference: "qualified" | "unqualified";
  /** Database type changes known to preserve how this dialect computes and decodes this kind. */
  compatible?: (type: BaseType, before: string, after: string) => boolean;
  /** Undeclared SQL kinds whose values checkValue verifies before transfer. */
  checkedTransfer?: Partial<Record<BaseType, string>>;
  /**
   * Validate a dynamic output at each read where its declaration cannot
   * guarantee its kind: always, where it has none and where it is a number.
   * One of no known kind (`Compiled.mixed`) is validated only where something
   * is computed from it, and then any value refuses it.
   */
  checkValue?: (
    value: Sql,
    type: BaseType,
    source: number,
    index: number,
    databaseType?: string,
  ) => Sql;
  /** Names with the same key cannot be told apart, even quoted. */
  key(name: string): string;
  /** Output keys that subquery renaming can assign to a different column. Receives folded keys. */
  shadowed?: (keys: readonly string[]) => ReadonlySet<string>;
  /**
   * Written before the text of a SQL question the statement reads in more
   * than one place, where the engine would else keep all its rows to read
   * them twice, and not stop at a limit (`NOT MATERIALIZED`).
   */
  again?: string;
  /** An engine may qualify the later of two equally named outputs on its own. */
  unqualifiedName?: (name: string) => string | undefined;
  /**
   * Whether a name the driver reports is one the engine shows for an output
   * that has none, which nothing around the statement can say (Trino's
   * `_col0`): such an output is read by its place. `names` are all it
   * reports for the statement: an engine that renames the second of two
   * alike in the result alone (GoogleSQL's `x_1`) says so of both, since the
   * first one's name then means either. True for a name that would do is
   * never wrong.
   */
  unnamed?: (name: string, names: readonly string[]) => boolean;
  /** A subquery with any repeated names needs a column list, even if they are unused. */
  uniqueRequired?: boolean;
  /**
   * A subquery takes neither a `WITH` of its own nor an order without a
   * limit: a question's `WITH` is written at the head of the statement and
   * its order ends in `OFFSET 0 ROWS` (`native/derived.ts`).
   */
  plainSubqueries?: true;
  /** Whether a column list can safely rename these outputs by position. */
  canPosition?: (names: string[]) => boolean;
  /**
   * `text`'s rows with its outputs renamed to `names` by position, for an
   * engine whose `WITH` takes no column list (GoogleSQL): the query a common
   * table expression holds. `name (names) AS (text)` is written where absent.
   */
  byPlace?: (text: Sql, names: readonly Sql[]) => Sql;
  /** One statement giving the original names in order without reading any rows. */
  describe(text: Sql, dialect: Dialect, alias: Sql): RenderedSql & { describeOnly?: true };
}

/** How the values of one kind of date-and-time type a driver reports read (`Dialect.nativeTimes`). */
export interface NativeTimeType {
  /** The types, as the driver names them. */
  pattern: RegExp;
  /** As instants, or as wall-clock times on the source zone. */
  time: "instant" | "source-local";
}

/**
 * The registry functions a dialect can run: those it writes itself or was
 * given a writer for (`registerFunction`), and those whose expansion uses
 * only functions it can run. `dialectSupport` says of which types, too.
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
    if (def && writerFor(def, dialect)) result = true;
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

/**
 * What a dialect can compute: its functions (`supportedFunctions`), each of
 * every type but those it withholds (`Dialect.withheld`). This is the
 * `supports` the builder reads (pass it to `resolve` and the listings of
 * `@novi/query`).
 */
export const dialectSupport = (dialect: Dialect, functions: FunctionRegistry): FunctionSupport =>
  functionSupport(supportedFunctions(dialect, functions), dialect.withheld);

/** The remainder of whole or exact numbers, as `dialect` writes it (`Dialect.remainder`). */
export const remainderOf = (dialect: Dialect, dividend: Sql, divisor: Sql): Sql =>
  dialect.remainder?.(dividend, divisor) ?? sql`(${dividend} % ${divisor})`;

/** The cast kinds parameters take, by the base type of the value they stand for. */
export function paramKindFor(type: BaseType, value: string | number | boolean | null): ParamKind {
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "number";
  if (type === "date") return "date";
  return "text";
}
