import { NoviError, type TimeUnit } from "@novi/core";
import { likePattern } from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredRead,
  TextMatch,
} from "../dialect.ts";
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

/** What a person reads when a number a question computes is past what the engine holds. */
export const NUMBER_OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

/**
 * The engine's error for a number past what it holds, the same on every
 * engine: whole-number arithmetic fails there rather than wrap or narrow.
 */
export function numberOverflow(error: unknown, details?: Record<string, string>): NoviError {
  return new NoviError(
    "query-failed",
    NUMBER_OVERFLOW,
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
 * A double column read with its infinities and not-a-number values as
 * missing (`Dialect.storedRead`), for an engine that stores them: `read` is
 * the column so read, and `negative` and `positive` the infinities as the
 * engine writes them. A comparison with a constant compares the column as
 * stored, bounded on the far side by the infinity it could pass: not a
 * number sorts above every number where the engine orders it (PostgreSQL,
 * DuckDB) and compares false where it does not, so `< +∞` leaves it out.
 * Equality with a constant, which is finite, is equality as stored.
 * `constantAs` writes the constant as the engine compares it with the
 * column best.
 */
export function finiteRead(
  column: Sql,
  read: Sql,
  negative: Sql,
  positive: Sql,
  constantAs: (constant: Compiled) => Sql = (constant) => constant.sql,
): StoredRead {
  return {
    sql: read,
    column,
    equalsAsStored: true,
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

/** The largest double, as SQL text. */
const DOUBLE_MAX = "1.7976931348623157e308";
/** The smallest double above zero, as SQL text. */
const DOUBLE_TINY = "4.9406564584124654e-324";

/** 2^`power`, as SQL text that reads back as exactly that double. */
const two = (power: number): Sql => raw(String(2 ** power));

/** Just under one, so a bound computed with one rounding is kept clear of the range's edge. */
const UNDER_ONE = raw("0.99999999999999");

/*
 * Double arithmetic for an engine that fails a result past a double's
 * range, or one too small to be told from zero (PostgreSQL, Redshift,
 * MySQL), where others hold infinity or zero: a result past the largest
 * double is missing, by the rules, and one too small to hold is zero, as on
 * those others. The edge is decided exactly as IEEE 754 rounding decides it
 * (a result is past the range when it rounds to infinity), by computing the
 * result halved, which rounds the same way and stays in range; ordinary
 * operands take the first branch and no more.
 *
 * No step can fail, whatever the values: PostgreSQL computes a part whose
 * operands are constants while planning, even in a branch the values would
 * not take, unless that branch's own condition is a constant that is false.
 * So each branch that scales an operand is entered on a condition on that
 * operand's own size.
 */

/** `a + b` or `a - b` of doubles: a sum past the range is missing. */
export function guardedSum(a: Sql, b: Sql, operator: "+" | "-"): Sql {
  const op = raw(` ${operator} `);
  const small = sql`(ABS(${a}) < ${two(1022)} AND ABS(${b}) < ${two(1022)}) OR ABS(${a}) < ${two(960)} OR ABS(${b}) < ${two(960)}`;
  // Here both are at least 2^960, so halving each is exact, and their halves' sum is in range.
  const halved = sql`ABS(${a} * 0.5${op}${b} * 0.5) >= ${two(1023)}`;
  return sql`(CASE WHEN ${small} THEN ${a}${op}${b} WHEN ${halved} THEN NULL ELSE ${a}${op}${b} END)`;
}

/**
 * Veltkamp's split of a double into a high part of 26 bits and the rest,
 * each a double, exactly: the parts Dekker's product multiplies.
 */
function split(value: Sql): [Sql, Sql] {
  const spread = sql`${raw("134217729.0")} * ${value}`;
  const high = sql`(${spread} - (${spread} - ${value}))`;
  return [high, sql`(${value} - ${high})`];
}

/**
 * `a × b` of doubles: missing past the range, and zero where the product
 * is too small to hold, that is at most 2^-1075 (half the smallest double,
 * which IEEE 754 rounds to zero). Written as `a × (b, missing, or zero)`, so
 * each operand's own value is multiplied in one place.
 */
export function guardedProduct(a: Sql, b: Sql): Sql {
  const ordinary = (value: Sql) => sql`ABS(${value}) BETWEEN ${two(-537)} AND ${two(511)}`;
  // Both above one: past the range for certain, or decided from the halved product.
  const large = sql`(CASE WHEN ABS(${a}) * ${UNDER_ONE} > ${raw(DOUBLE_MAX)} / ABS(${b}) THEN NULL WHEN ABS((${a} * 0.5) * ${b}) >= ${two(1023)} THEN NULL ELSE ${b} END)`;
  // Both below one, and the product above 2^-1076: scaled by 2^1200 (each
  // operand by 2^600, exactly, to between 2^-474 and 2^600), it is compared
  // with 2^125. Where it rounds to 2^125 itself, the sign of its rounding
  // error decides, by Dekker's product, whose parts are all normal there.
  const [left, right] = [sql`(ABS(${a}) * ${two(600)})`, sql`(ABS(${b}) * ${two(600)})`];
  const [leftHigh, leftLow] = split(left);
  const [rightHigh, rightLow] = split(right);
  const error = sql`((((${leftHigh} * ${rightHigh} - ${two(125)}) + ${leftHigh} * ${rightLow}) + ${leftLow} * ${rightHigh}) + ${leftLow} * ${rightLow})`;
  const small = sql`(CASE WHEN ABS(${a}) * 4 <= ${raw(DOUBLE_TINY)} / ABS(${b}) THEN 0 ELSE (CASE SIGN(${left} * ${right} - ${two(125)}) WHEN -1 THEN 0 WHEN 0 THEN (CASE WHEN ${error} <= 0 THEN 0 ELSE ${b} END) ELSE ${b} END) END)`;
  const gate = sql`(CASE WHEN (${ordinary(a)} AND ${ordinary(b)}) OR ${b} = 0 THEN ${b} WHEN ABS(${a}) > 1 AND ABS(${b}) > 1 THEN ${large} WHEN ABS(${a}) < 1 AND ABS(${b}) < 1 THEN ${small} ELSE ${b} END)`;
  return sql`${a} * ${gate}`;
}

/**
 * True division of doubles, missing when dividing by zero or past the
 * range, and zero where the quotient is too small to hold: there exactly,
 * as `|a| × 2^54 ≤ |b| × 2^-1021`, both sides exact.
 */
export function exactDivide(a: Sql, b: Sql): Sql {
  const ordinary = (value: Sql) => sql`ABS(${value}) BETWEEN ${two(-511)} AND ${two(511)}`;
  const quotient = sql`${a} / ${b}`;
  // |b| < 1: past the range only where |a| ≥ |b| × 2^1022, so |a| ≥ 2^-52.
  const large = sql`(CASE WHEN ABS(${a}) >= ABS(${b}) * ${two(1022)} THEN (CASE WHEN ABS(${a}) * ${UNDER_ONE} > ABS(${b}) * ${raw(DOUBLE_MAX)} THEN NULL WHEN ABS((${a} * 0.5) / ${b}) >= ${two(1023)} THEN NULL ELSE ${quotient} END) ELSE ${quotient} END)`;
  // |b| > 1: zero only where |a| ≤ |b| × 2^-1075, so |a| < 1.
  const small = sql`(CASE WHEN ABS(${a}) * ${two(54)} <= ABS(${b}) * ${two(-1021)} THEN ${a} * 0 ELSE ${quotient} END)`;
  return sql`(CASE WHEN ${b} = 0 THEN NULL WHEN (${ordinary(a)} AND ${ordinary(b)}) OR ${a} = 0 THEN ${quotient} WHEN ABS(${b}) < 1 AND ABS(${a}) >= ${two(-52)} THEN ${large} WHEN ABS(${b}) > 1 AND ABS(${a}) < 1 THEN ${small} ELSE ${quotient} END)`;
}

/**
 * `+`, `-`, and `*` with a double result written through the guards above,
 * each operand as a double (`double`); others as `writers` write them.
 */
export function guardedArithmetic(
  writers: Record<"+" | "-" | "*" | "abs", FunctionWriter>,
  double: (value: Sql) => Sql,
): Record<"+" | "-" | "*" | "abs", FunctionWriter> {
  const binary =
    (name: "+" | "-" | "*", guard: (a: Sql, b: Sql) => Sql): FunctionWriter =>
    (context) => {
      const [left, right] = context.args as [Compiled, Compiled | undefined];
      if (context.call.type !== "float" || right === undefined || context.args.length !== 2) {
        return writers[name](context);
      }
      return { sql: guard(double(left.sql), double(right.sql)), type: "float" };
    };
  return {
    ...writers,
    "+": binary("+", (a, b) => guardedSum(a, b, "+")),
    "-": binary("-", (a, b) => guardedSum(a, b, "-")),
    "*": binary("*", guardedProduct),
  };
}

/**
 * True division of doubles for an engine that fails a quotient past a
 * double's range, decided with one rounded bound each way: a quotient past
 * the largest double is missing, and one too small to hold is zero, near
 * those edges to within a rounding. Missing when dividing by zero.
 */
export function guardedDivide(a: Sql, b: Sql): Sql {
  const top = sql`ABS(${a})`;
  const bottom = sql`ABS(${b})`;
  const past = sql`${top} > LEAST(${bottom}, 1) * ${raw(DOUBLE_MAX)}`;
  const below = sql`${bottom} > 1 AND ${top} <= GREATEST(${bottom}, 1) * ${raw(DOUBLE_TINY)}`;
  return sql`(CASE WHEN ${past} THEN NULL WHEN ${below} THEN ${a} * 0 ELSE ${a} / NULLIF(${b}, 0) END)`;
}

/** True division in `double precision`, missing when dividing by zero or past a double's range. */
export const doubleDivide = (a: Sql, b: Sql): Sql =>
  exactDivide(sql`CAST(${a} AS double precision)`, sql`CAST(${b} AS double precision)`);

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
  // numeric_value_out_of_range
  if (state === "22003") return numberOverflow(error, details);
  if (state.startsWith("08") || state.startsWith("28") || state === "57P01" || state === "57P03") {
    return engineError("datasource-unavailable", error, details);
  }
  return engineError("query-failed", error, details);
}
