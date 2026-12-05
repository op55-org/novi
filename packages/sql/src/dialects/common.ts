import { NoviError, type TimeUnit } from "@novi/core";
import { likePattern } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, TextMatch } from "../dialect.ts";
import { raw, type Sql, sql, word } from "../sql.ts";

/** Pieces several dialects share. */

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

/** A checked `LIMIT`. */
export function limitClause(rows: number): Sql {
  if (!Number.isSafeInteger(rows) || rows < 0)
    throw new Error(`A row limit must be a whole number, not ${rows}.`);
  return raw(`LIMIT ${rows}`);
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

/** True division in `double precision`, missing when dividing by zero. */
export const doubleDivide = (a: Sql, b: Sql): Sql =>
  sql`(CAST(${a} AS double precision) / NULLIF(CAST(${b} AS double precision), 0))`;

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
  if (state.startsWith("08") || state.startsWith("28") || state === "57P01" || state === "57P03") {
    return engineError("datasource-unavailable", error, details);
  }
  return engineError("query-failed", error, details);
}
