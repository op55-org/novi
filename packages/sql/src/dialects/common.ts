import {
  NoviError,
  RESULT_READERS,
  type RelationInfo,
  readableCalendar,
  type TimeUnit,
} from "@novi/core";
import { type JoinColumn, lex } from "@novi/query";
import { likePattern } from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  StoredRead,
  TextMatch,
  TimeSettings,
} from "../dialect.ts";
import { param, raw, render, type Sql, sql, word } from "../sql.ts";

/** Pieces several dialects share. */

/** Calendars starting inside the result clock but extending beyond its last day.
 * Casting a far-off DATE to timestamp could overflow. Keep each bound in
 * the column's type and include the whole of the last visible millisecond,
 * by ending before the next one (every zone's last is a whole second).
 * The bound is a constant the planner folds. Text cast to a time, or an
 * interval added to one, would be worked out again for each row. */
export const calendarPresent: NonNullable<Dialect["keyPresent"]> = (value, field, settings) => {
  const end = calendarEnd(field, settings);
  return end && sql`${value} ${raw(end.included ? "<=" : "<")} ${end.bound}`;
};

/** The times past the calendar `calendarPresent` keeps to. */
export const calendarPast = (
  value: Sql,
  field: JoinColumn,
  settings: TimeSettings,
): Sql | undefined => {
  const end = calendarEnd(field, settings);
  return end && sql`${value} ${raw(end.included ? ">" : ">=")} ${end.bound}`;
};

/** The last time of the result's calendar in a column's own type, or the first past it. */
function calendarEnd(
  field: JoinColumn,
  settings: TimeSettings,
): { bound: Sql; included: boolean } | undefined {
  const base = field.baseType,
    storage = field.temporalStorage;
  if (base !== "date" && base !== "datetime") return;
  if (storage === "epoch-ms" || storage === "epoch-seconds" || storage === "iso-text") return;
  const local =
    storage === "local" ||
    (!storage && !/timestamptz|with time zone/i.test(field.databaseType ?? ""));
  const clock = base === "date" ? settings.reportTimeZone : local ? settings.sourceTimeZone : "UTC";
  const [, end] = readableCalendar(clock);
  const last = new Date(end).toISOString().slice(1);
  if (base === "date")
    return { bound: param(last.slice(0, last.indexOf("T")), "date"), included: true };
  const after = param(last.replace(".000Z", ".001"), "local");
  return { bound: local ? after : sql`(${after} AT TIME ZONE 'UTC')`, included: false };
}

/**
 * The milliseconds since 1970 a result's calendar holds, and the first second
 * past them: the range of `countWithin` for an engine whose own goes further.
 */
export const RESULT_COUNTS = [
  -RESULT_READERS.EPOCH_LIMIT,
  RESULT_READERS.EPOCH_LIMIT + 1000,
] as const;

/**
 * A bound of `countWithin` as a double, which an engine compares with every
 * number, where it casts a whole one to a decimal column's own type and
 * fails if that is narrower (DuckDB, ClickHouse).
 */
export const asDoubleText = (bound: number): string => bound.toExponential();

/**
 * A stored count of seconds (`perSecond` 1) or milliseconds (1000) since 1970
 * where it is a time from the first of `range` to before the second, in
 * milliseconds, else missing: what an engine that fails on a count past its
 * calendar, or shows another time for it, is given to read. A number that is
 * not finite is in no range. `write` is how the engine is given a bound it
 * compares with any number type.
 */
export function countWithin(
  count: Sql,
  perSecond: 1 | 1000,
  range: readonly [number, number],
  write: (bound: number) => string = String,
): Sql {
  const [from, to] = range.map((at) => raw(write((at / 1000) * perSecond))) as [Sql, Sql];
  return sql`(CASE WHEN ${count} >= ${from} AND ${count} < ${to} THEN ${count} END)`;
}

/**
 * An identifier quoted with `quote`, doubling it inside. Names are written
 * exactly as the database reports them; a NUL character cannot be written
 * safely in any engine and is refused.
 */
export function quoteWith(quote: string): (name: string) => string {
  return (name) => {
    if (name.includes("\u0000")) {
      throw new NoviError(
        "invalid-query",
        "A table or column name contains a character that cannot be written.",
      );
    }
    return `${quote}${name.replaceAll(quote, quote + quote)}${quote}`;
  };
}

/**
 * `LIKE` with `!` as the escape character; ignoring case, both sides are
 * folded first (`fold`), so the match does not depend on the database's
 * collation or on what its `ILIKE` folds.
 */
export function likeMatch(
  dialect: Dialect,
  fold: (text: Sql) => Sql,
  text: Sql,
  needle: Compiled,
  where: TextMatch,
  caseSensitive: boolean,
): Sql {
  const pattern = likePattern(needle, where, dialect);
  if (caseSensitive) return sql`(${text} LIKE ${pattern} ESCAPE '!')`;
  return sql`(${fold(text)} LIKE ${fold(pattern)} ESCAPE '!')`;
}

/**
 * Unicode simple case folding from an engine's `LOWER`, which applies the
 * simple lowercase mapping: the two differ only for these letters, which
 * fold to another letter's lowercase. They are mapped after lowering
 * (`FOLD_FROM` to `FOLD_TO`, letter by letter). `İ` folds to itself, not to
 * `i`, so before lowering it becomes `FOLD_KEEP`, a noncharacter no text
 * holds. The SQLite dialect's `novi_fold` (in `@novi/core`) does the same.
 */
export const FOLD_FROM =
  "\u017f\u00b5\u0345\u1fbe\u03d0\u03f5\u03d1\u03f0\u03d6\u03f1\u03c2\u03d5\u1c80\u1c81\u1c82\u1c83\u1c84\u1c85\u1c86\u1c87\u1c88\u1e9b";
export const FOLD_TO =
  "\u0073\u03bc\u03b9\u03b9\u03b2\u03b5\u03b8\u03ba\u03c0\u03c1\u03c3\u03c6\u0432\u0434\u043e\u0441\u0442\u0442\u044a\u0463\ua64b\u1e61";
export const FOLD_KEEP = { from: "İ", to: "\ufdd0" } as const;

/**
 * The grammar of `to-number`: space, tab, or line breaks around; an optional
 * sign; digits with an optional point, or a point and digits; an optional
 * exponent of at most three digits.
 */
export const NUMBER_GRAMMAR =
  "^[ \t\r\n]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]{1,3})?[ \t\r\n]*$";

/** A string constant of Novi's own as SQL text, quotes doubled. */
export const quoted = (text: string): Sql => raw(`'${text.replaceAll("'", "''")}'`);

/** Folding through `TRANSLATE` and `LOWER`, for engines that have both. */
export const translateFold = (text: Sql): Sql =>
  sql`TRANSLATE(LOWER(TRANSLATE(${text}, ${quoted(FOLD_KEEP.from)}, ${quoted(FOLD_KEEP.to)})), ${quoted(FOLD_FROM)}, ${quoted(FOLD_TO)})`;

/**
 * The grammar of `iso-text` values, as regular expressions every engine reads
 * the same way (no backslashes, no lookaround): `parseIsoText` of
 * `@novi/core` in SQL. Years have four digits from 0001; days and times must
 * exist on the calendar.
 */
const YEAR = "(000[1-9]|00[1-9][0-9]|0[1-9][0-9]{2}|[1-9][0-9]{3})";
const LEAP_YEAR = "([0-9]{2}(0[48]|[2468][048]|[13579][26])|([2468][048]|[13579][26]|0[48])00)";
const MONTH_DAY =
  "((0[1-9]|1[0-2])-(0[1-9]|1[0-9]|2[0-8])|(0[13-9]|1[0-2])-(29|30)|(0[13578]|1[02])-31)";
const DATE = `(${YEAR}-${MONTH_DAY}|${LEAP_YEAR}-02-29)`;
const TIME = "[T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,9})?)?";
const OFFSET = "(Z|z|[+-](0[0-9]|1[0-4])(:?[0-5][0-9])?)";
/**
 * The digits of a fraction of a second past milliseconds, the precision
 * Novi carries: a time read from text is cut there, never rounded up into
 * the next millisecond (or day). The first group is what is kept.
 */
export const PAST_MILLISECONDS = "([.][0-9]{3})[0-9]+";

/** ISO text without an offset: a day, or a day and a time. */
export const ISO_LOCAL = `^${DATE}(${TIME})?$`;
/** ISO text with `Z` or an offset after the time. */
export const ISO_ZONED = `^${DATE}${TIME}${OFFSET}$`;

/** A sort key with `NULLS LAST`, for engines that have it. */
export const nullsLast = (value: Sql, direction: "asc" | "desc"): Sql =>
  sql`${value} ${raw(direction === "asc" ? "ASC" : "DESC")} NULLS LAST`;

/** The digits after the point of an exact number bound as text (`-12.50` has 2). */
export function scaleOf(value: string | number | boolean | null): number {
  const text = String(value);
  const point = text.indexOf(".");
  return point < 0 ? 0 : text.length - point - 1;
}

/**
 * A decimal's value in one form, whatever way it is written (`2.50`,
 * `2.5`, `25e-1` are `25e-1`): its sign, its digits without leading or
 * trailing zeros, and the power of ten they are multiplied by.
 */
function canonicalDecimal(text: string): string | null {
  const match = /^([-+]?)(\d*)(?:\.(\d*))?(?:e([-+]?\d+))?$/i.exec(text.trim());
  if (match === null) return null;
  const [, sign = "", whole = "", fraction = "", power = "0"] = match;
  let digits = `${whole}${fraction}`.replace(/^0+/, "");
  let exponent = Number(power) - fraction.length;
  if (digits === "") return "0";
  const trailing = /0+$/.exec(digits)?.[0].length ?? 0;
  digits = digits.slice(0, digits.length - trailing);
  exponent += trailing;
  return `${sign === "-" ? "-" : ""}${digits}e${exponent}`;
}

/**
 * A number written in full (`25e-1`, `2.50`, and the double `2.5` are
 * `{ whole: "2", places: "5" }`; `1e+21` has 22 whole digits): its sign,
 * its whole digits without leading zeros, and its places without trailing
 * zeros; zero has neither. Null for text that is not a number, or whose
 * point is more than 400 digits from its first digit (a double's is at
 * most 324). A double is written as its shortest text.
 */
export function fullDigits(
  value: string | number,
): { negative: boolean; whole: string; places: string } | null {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const canonical = canonicalDecimal(String(value));
  if (canonical === null) return null;
  const match = /^(-?)(\d+)e(-?\d+)$/.exec(canonical);
  if (match === null) return { negative: false, whole: "", places: "" };
  const [, sign, digits = "", power = "0"] = match;
  const point = digits.length + Number(power);
  if (Math.abs(point) > 400) return null;
  const negative = sign === "-";
  if (point >= digits.length) {
    return { negative, whole: digits + "0".repeat(point - digits.length), places: "" };
  }
  if (point <= 0) return { negative, whole: "", places: "0".repeat(-point) + digits };
  return { negative, whole: digits.slice(0, point), places: digits.slice(point) };
}

/**
 * Whether a double reads back as the number `text` writes (`0.1`, `2.50`,
 * `9223372036854775808`; not `0.12345678901234567891` or
 * `9007199254740993`): the sense in which an engine whose numbers are
 * doubles holds it.
 */
export function doubleHolds(text: string): boolean {
  const value = Number(text);
  return Number.isFinite(value) && canonicalDecimal(String(value)) === canonicalDecimal(text);
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** Whether exact digits with no fraction (`-12`) are a signed 64-bit integer. */
export function fitsInt64(text: string): boolean {
  if (!/^[-+]?\d+$/.test(text.trim())) return false;
  const value = BigInt(text.trim());
  return value >= INT64_MIN && value <= INT64_MAX;
}

/**
 * A table's primary key, where it is one column, as the order its engine
 * reads the table in at no cost (`Dialect.freeOrder`): the order it keeps
 * the rows in, or its key's index, read in order and stopped at a limit.
 * The metadata does not say the order of a key's columns, which an index
 * of several is read in, so a key of several gives none.
 */
export function singleKeyOrder(table: RelationInfo): string[] {
  const key = table.columns.filter((column) => column.primaryKey);
  return key.length === 1 ? key.map((column) => column.name) : [];
}

/** Engines that keep duplicate names in a subquery, and distinguish case in quoted names. */
export const namedColumns: Dialect["nativeColumns"] = {
  reference: "qualified",
  key: (name) => name,
  describe: (text, dialect, alias) =>
    render(sql`SELECT * FROM (\n${text}\n) AS ${alias} LIMIT 0`, dialect),
};

/**
 * A subquery renames duplicates on SQLite and refuses them on MySQL
 * and MariaDB. Even (SELECT ... LIMIT n) LIMIT 0 can do that. Limit the
 * SELECT itself, replacing only its outer LIMIT. Keep the corresponding
 * bindings: ? in order, ?N numbered in order of first use. A VALUES
 * statement takes no LIMIT on SQLite and has distinct generated names.
 */
export const describeSelect: Dialect["nativeColumns"]["describe"] = (fragment, dialect, alias) => {
  const { text, params, kinds } = render(fragment, dialect);
  let start = 0;
  let depth = 0;
  let end = text.length;
  let values = false;
  const scan = (to: number) => {
    for (const match of text.slice(start, to).matchAll(/[()]|[\w$\u0080-\uffff]+/gu)) {
      const word = match[0].toUpperCase();
      if (word === "(") depth++;
      else if (word === ")") depth--;
      else if (depth === 0 && word === "LIMIT") end = Math.min(end, start + match.index);
      else if (depth === 0 && (word === "VALUES" || word === "SELECT")) values = word === "VALUES";
    }
  };
  const { tokens } = lex(text, dialect.syntax, (_, from, to) => {
    scan(from);
    start = to;
  });
  scan(text.length);
  if (values) return render(sql`SELECT * FROM (\n${fragment}\n) AS ${alias} LIMIT 0`, dialect);
  let retained = 0;
  for (const token of tokens) {
    if (token.kind !== "placeholder" || token.start >= end) continue;
    retained = token.text === "?" ? retained + 1 : Math.max(retained, Number(token.text.slice(1)));
  }
  return {
    text: `${text.slice(0, end)}\nLIMIT 0`,
    params: params.slice(0, retained),
    kinds: kinds.slice(0, retained),
  };
};

/** Quoted identifiers that ignore the case of ASCII letters only. */
export const asciiName = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** A checked `LIMIT`. */
export function limitClause(rows: number): Sql {
  if (!Number.isSafeInteger(rows) || rows < 0)
    throw new Error(`A row limit must be a whole number, not ${rows}.`);
  return raw(`LIMIT ${rows}`);
}

/** A checked `OFFSET`, after a `LIMIT`. */
export function offsetClause(rows: number): Sql {
  if (!Number.isSafeInteger(rows) || rows < 0)
    throw new Error(`An offset must be a whole number, not ${rows}.`);
  return raw(`OFFSET ${rows}`);
}

/** Wall-clock text as `YYYY-MM-DD HH:MM:SS.sss`, from the `YYYY-MM-DDTHH:MM:SS.sss` the compiler binds. */
export const spaced = (local: string): string => local.replace("T", " ");

/** A message for an engine error a person can act on, keeping the engine's error as the cause. */
export function engineError(
  code: "query-failed" | "query-timeout" | "query-cancelled" | "datasource-unavailable",
  error: unknown,
  details?: Record<string, string>,
): NoviError {
  const messages = {
    "query-failed": "The database could not run this query.",
    "query-timeout": "The query took too long and was stopped.",
    "query-cancelled": "The query was cancelled.",
    "datasource-unavailable":
      "The database could not be reached. Check the data source's connection.",
  } as const;
  return new NoviError(
    code,
    messages[code],
    details === undefined ? { cause: error } : { cause: error, details },
  );
}

/** What a person reads when a number a question computes is past what the engine holds. */
export const NUMBER_OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

/** What a person reads when a number a question computes is too near zero for the engine to hold. */
export const NUMBER_UNDERFLOW =
  "A number this question computes is too near zero for the database to hold. Leave out the smallest values, or compute with larger ones.";

/**
 * The engine's error for a number past what it holds, the same on every
 * engine: whole-number arithmetic fails there rather than wrap or narrow,
 * and so does double arithmetic for each row on an engine that fails a
 * double past its range (`Dialect.overflow`). With `underflow`, a number
 * too near zero to hold, which such an engine fails too.
 */
export function numberOverflow(
  error: unknown,
  details?: Record<string, string>,
  underflow = false,
): NoviError {
  return new NoviError(
    "query-failed",
    underflow ? NUMBER_UNDERFLOW : NUMBER_OVERFLOW,
    details === undefined ? { cause: error } : { cause: error, details },
  );
}

/** A text property of an unknown error, if it has one. */
export function errorField(error: unknown, key: string): string | number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

/** A value in the final select list, for engines whose drivers read every type as it is. */
export const plainOutput = (dialect: Dialect, value: Compiled): Sql =>
  value.time === undefined ? value.sql : dialect.time.output(value.sql, value.time);

/** The standard `EXTRACT` fields, for engines that read them as PostgreSQL does. */
const EXTRACT_FIELDS: Record<ClockPart, string> = {
  year: "YEAR",
  quarter: "QUARTER",
  month: "MONTH",
  day: "DAY",
  hour: "HOUR",
  minute: "MINUTE",
  second: "SECOND",
  dow: "DOW",
  doy: "DOY",
};

/**
 * A part of a wall-clock time as a whole number, through `EXTRACT` (`DOW`
 * counts from 0 for Sunday). Seconds are floored, whether the engine gives
 * their fraction (PostgreSQL) or not (Redshift).
 */
export const extractPart = (local: Sql, part: ClockPart): Sql =>
  part === "second"
    ? sql`CAST(FLOOR(EXTRACT(SECOND FROM ${local})) AS integer)`
    : sql`CAST(EXTRACT(${word(EXTRACT_FIELDS, part)} FROM ${local}) AS integer)`;

const TRUNC_UNITS: Record<Exclude<TimeUnit, "week">, string> = {
  minute: "'minute'",
  hour: "'hour'",
  day: "'day'",
  month: "'month'",
  quarter: "'quarter'",
  year: "'year'",
};

/** `DATE_TRUNC` to a unit other than the week, whose start the dialect decides. */
export const dateTrunc = (unit: Exclude<TimeUnit, "week">, local: Sql): Sql =>
  sql`DATE_TRUNC(${word(TRUNC_UNITS, unit)}, ${local})`;

/**
 * A double column of an engine that stores infinities and not a number
 * (`Dialect.storedRead`), read as it is stored, so the engine's own
 * arithmetic and aggregates run over the column itself and an index, a
 * sort key, or a projection that serves the column still serves them. Such
 * a value is missing by the rules: the compiler makes it so where it is
 * used (`StoredRead.nonFinite`). `negative` and `positive` are the
 * infinities as the engine writes them. A comparison with a constant
 * compares the column as stored, bounded on the far side by the infinity it
 * could pass: not a number sorts above every number where the engine
 * orders it (PostgreSQL, DuckDB) and compares false where it does not, so
 * `< +∞` leaves it out. Equality with a constant, which is finite, is
 * equality as stored, and two such columns are equal as stored where one is
 * finite (`present`). `constantAs` writes the constant as the engine
 * compares it with the column best. The values that are missing
 * (`absent`) are the two ranges past the infinities, which hold not a
 * number where it sorts above every number; where it compares false
 * (`nanComparesFalse`), they are what `present` is not, which ClickHouse's
 * sort key still reads as ranges.
 */
export function finiteRead(
  column: Sql,
  negative: Sql,
  positive: Sql,
  constantAs: (constant: Compiled) => Sql = (constant) => constant.sql,
  nanComparesFalse = false,
): StoredRead {
  const present = sql`(${column} > ${negative} AND ${column} < ${positive})`;
  return {
    sql: column,
    column,
    nonFinite: true,
    equalsAsStored: true,
    key: "double",
    present,
    absent: nanComparesFalse
      ? sql`(${column} IS NULL OR NOT ${present})`
      : sql`(${column} IS NULL OR ${column} <= ${negative} OR ${column} >= ${positive})`,
    compare: (operator, constant) => {
      const compared = sql`${column} ${raw(operator)} ${constantAs(constant)}`;
      if (operator === "=") return sql`(${compared})`;
      const bound =
        operator === "<" || operator === "<="
          ? sql`${column} > ${negative}`
          : sql`${column} < ${positive}`;
      return sql`(${compared} AND ${bound})`;
    },
  };
}

/**
 * An operand of a division as the engine's double (`cast`), where it is not
 * one, and a divisor that may not be finite made missing first
 * (`Dialect.finite`), so a division by an infinity is missing rather than zero.
 */
export function divisionOperands(
  dialect: Dialect,
  cast: (value: Sql) => Sql,
  a: Compiled,
  b: Compiled,
): [Sql, Sql] {
  const operand = (value: Sql, type: Compiled["type"]) => (type === "float" ? value : cast(value));
  const divisor = b.nonFinite === true ? dialect.finite(b.sql) : b.sql;
  return [operand(a.sql, a.type), operand(divisor, b.type)];
}

/** The refusal of a `list` by a dialect that declares no `bindList`: the compiler never writes one there. */
export function noList(engine: string): never {
  throw new Error(`${engine} binds no list as one value: its dialect declares no bindList.`);
}

/** Whether `divisor` is a constant number other than zero, so dividing by it needs no test. */
function constantDivisor(divisor: Compiled): boolean {
  const value = divisor.literal?.value;
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && divisor.literal?.as === "number"
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(number) && number !== 0;
}

/**
 * `dividend / divisor`, the divisor made missing at zero by `atZero` unless
 * it is a constant other than zero (`given` is the divisor as compiled).
 */
export function quotientOf(
  dividend: Sql,
  divisor: Sql,
  given: Compiled,
  atZero: (divisor: Sql) => Sql,
): Sql {
  return sql`(${dividend} / ${constantDivisor(given) ? divisor : atZero(divisor)})`;
}

/** True division in `double precision` for each row, missing when dividing by zero. */
export function doubleDivide(dialect: Dialect, a: Compiled, b: Compiled): Sql {
  const [dividend, divisor] = divisionOperands(
    dialect,
    (value) => sql`CAST(${value} AS double precision)`,
    a,
    b,
  );
  return quotientOf(dividend, divisor, b, (value) => sql`NULLIF(${value}, 0)`);
}

/** Division in `double precision` with no guard, for `Dialect.quotient`. */
export const doubleQuotient = (a: Sql, b: Sql): Sql =>
  sql`(CAST(${a} AS double precision) / CAST(${b} AS double precision))`;

/**
 * An error from an engine that reports PostgreSQL's SQLSTATE codes (`code`)
 * as a Novi error: cancelled or timed out, unreachable, or failed. `cancel`
 * decides between a timeout and a cancel for `57014`, from the message.
 */
export function sqlstateError(
  error: unknown,
  cancel: (message: string) => "query-timeout" | "query-cancelled",
): NoviError {
  const state = String(errorField(error, "code") ?? "");
  const message = String(errorField(error, "message") ?? "");
  const details = state === "" ? undefined : { sqlstate: state };
  if (state === "57014") return engineError(cancel(message), error, details);
  // numeric_value_out_of_range: past the range, or too near zero ("underflow")
  if (state === "22003") return numberOverflow(error, details, /underflow/i.test(message));
  if (state.startsWith("08") || state.startsWith("28") || state === "57P01" || state === "57P03") {
    return engineError("datasource-unavailable", error, details);
  }
  return engineError("query-failed", error, details);
}
