import { formatLocal, NoviError, type ParamKind, type TimeUnit } from "@novi/core";
import {
  binWriter,
  quantileOf,
  roundDigits,
  STANDARD_FUNCTIONS,
  widenedArithmetic,
  without,
} from "../compile/functions.ts";
import type {
  CallContext,
  ClockPart,
  Comparison,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredRead,
  TextMatch,
} from "../dialect.ts";
import type { NativeLanguage } from "../native/language.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  divisionOperands,
  engineError,
  errorField,
  FOLD_FROM,
  FOLD_KEEP,
  FOLD_TO,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  noList,
  nullsLast,
  numberOverflow,
  PAST_MILLISECONDS,
  quoted,
  quoteWith,
  quotientOf,
  scaleOf,
} from "./common.ts";

/**
 * InfluxDB 3 (Core, Enterprise, Cloud), whose SQL is Apache DataFusion's;
 * written and tested against InfluxDB 3 Core 3.12 (DataFusion 52). Values
 * are named parameters (`$1`), sent apart from the statement as a JSON
 * object.
 *
 * Time values are typed by what they are:
 *
 * | Kind | DataFusion value |
 * | --- | --- |
 * | `instant` | A `Timestamp` without a zone, read on UTC: InfluxDB's own `time` column is one. |
 * | `source-local`, `report-local` | A `Timestamp` without a zone whose reading is the wall-clock time. |
 * | `date` | A `Date32`. |
 *
 * DataFusion differs from standard SQL in ways this dialect works around:
 *
 * - Whole-number arithmetic wraps past 64 bits, and so do sums: whole
 *   numbers are computed as `DECIMAL(38, 0)`, whose arithmetic fails past
 *   38 digits, and summed as `DECIMAL(76, 0)`.
 * - Doubles compare, group, and sort by IEEE 754's total order: `-0` is
 *   not `0`, and not a number equals itself and sorts above infinity.
 *   Double arithmetic gives infinity past the largest double. Where the
 *   compiler makes a double missing that may not be finite (`finite`),
 *   zero's sign is dropped too, and a stored double is compared with a
 *   constant by its value, never as a key or in a list as stored.
 * - `UPPER` and `LOWER` apply Unicode's full mappings (`ß` is `SS`), and
 *   `TRANSLATE` replaces grapheme clusters rather than characters; case is
 *   mapped one character to one around them.
 * - `LIKE` takes no escape character but a backslash: text is matched
 *   with `strpos`, `starts_with`, and `ends_with`, which take no pattern.
 * - A zone cannot be a parameter (`AT TIME ZONE` takes only a literal), so
 *   a zone's name is written into the statement, checked against the
 *   zones Node knows and a grammar with no quote or backslash.
 * - A timestamp holds nanoseconds from 1677 to 2262: a time bound outside
 *   that is refused, and text outside it reads as missing.
 * - A statement is parsed at most 50 levels deep; one deeper is refused by
 *   the server, and the dialect keeps its own writers shallow.
 *
 * Variance and standard deviation are not offered: DataFusion's `VAR_SAMP`
 * loses digits far from zero (three values at 1e14 + 1, 2, 4 give 2.3398
 * where 2.3333 is right).
 */

/** The largest double, as SQL text. */
const DOUBLE_MAX = "1.7976931348623157e308";

/**
 * A double made missing where it is infinite or not a number, and `-0`
 * made `0`: DataFusion compares doubles by their total order, in which
 * `-0` is below `0`, so a sign the other engines ignore would split a
 * group or fail an equality.
 */
const finite = (value: Sql): Sql =>
  sql`(CASE WHEN abs(${value}) <= ${raw(DOUBLE_MAX)} THEN ${value} + 0.0 END)`;

/**
 * A zone's name as SQL text. DataFusion's `AT TIME ZONE` takes only a
 * literal, never a parameter, so the name is written into the statement:
 * only one Node knows as a zone, of letters, digits, `/`, `_`, `+`, and
 * `-`, so it can hold no quote and cannot end the literal.
 */
function zoneName(name: string): Sql {
  if (!/^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/.test(name) || !knownZone(name)) {
    throw new NoviError("invalid-query", `"${name}" is not a time zone InfluxDB can use.`);
  }
  return raw(`'${name}'`);
}

const zones = new Map<string, boolean>();

/** Whether Node knows `name` as a zone. */
function knownZone(name: string): boolean {
  let known = zones.get(name);
  if (known === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: name });
      known = true;
    } catch {
      known = false;
    }
    zones.set(name, known);
  }
  return known;
}

/** An instant (a `Timestamp` read on UTC) as the reading of `name`'s clock. */
function toLocal(instant: Sql, name: string): Sql {
  if (name === "UTC") return instant;
  return sql`to_local_time(arrow_cast(${instant}, 'Timestamp(ns, "UTC")') AT TIME ZONE ${zoneName(name)})`;
}

/**
 * `local` read with the offset a day before (`first`) and a day after
 * (`second`), from conversions from UTC alone: DataFusion's conversion
 * from a zone fails on a reading a clock change skips or shows twice.
 */
function readWithOffsets(local: Sql, name: string): { first: Sql; second: Sql } {
  const back = (shift: string) => {
    const moved = sql`(${local} ${raw(shift)} INTERVAL '1 day')`;
    return sql`(${local} - (${toLocal(moved, name)} - ${moved}))`;
  };
  return { first: back("-"), second: back("+") };
}

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`, with conversions from UTC alone: the reading
 * read with the offset a day before and a day after. Away from a change
 * they agree. When clocks go back, the first is the first of two instants
 * while it still shows the reading; when they go forward, a skipped
 * reading shows on neither, and the first has the offset before the
 * change.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const { first, second } = readWithOffsets(local, name);
  return sql`(CASE WHEN ${toLocal(first, name)} <> ${local} AND ${toLocal(second, name)} = ${local} THEN ${second} ELSE ${first} END)`;
}

/**
 * `TimeDialect.shownLocal`: a reading the second instant shows is one the
 * zone shows; any other is shown by the first, past the change for one
 * the clock skips.
 */
function shownLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const { first, second } = readWithOffsets(local, name);
  return sql`(CASE WHEN ${toLocal(second, name)} = ${local} THEN ${local} ELSE ${toLocal(first, name)} END)`;
}

const PARTS: Record<ClockPart, string> = {
  year: "'year'",
  quarter: "'quarter'",
  month: "'month'",
  day: "'day'",
  hour: "'hour'",
  minute: "'minute'",
  second: "'second'",
  dow: "'dow'",
  doy: "'doy'",
};

const TRUNC_UNITS: Record<Exclude<TimeUnit, "week">, string> = {
  minute: "'minute'",
  hour: "'hour'",
  day: "'day'",
  month: "'month'",
  quarter: "'quarter'",
  year: "'year'",
};

/**
 * An interval of `amount` whole `unit`s. DataFusion multiplies no interval
 * by a number, but reads one from text; a missing amount gives a missing
 * interval (`||` keeps it missing where `concat` would not).
 */
const interval = (amount: Sql, unit: "days" | "months" | "minutes"): Sql =>
  sql`CAST(CAST(CAST(${amount} AS BIGINT) AS VARCHAR) || ${raw(`' ${unit}'`)} AS INTERVAL)`;

/** Whether text matches a pattern (Rust's `regex`, which reads `ISO_LOCAL` and the like as every engine does). */
const matches = (text: Sql, pattern: string): Sql => sql`regexp_like(${text}, ${quoted(pattern)})`;

/**
 * Years whose every instant a nanosecond timestamp holds: DataFusion's
 * timestamps reach from 1677-09-21 to 2262-04-11. Text naming a time
 * outside them is read as missing rather than failing the statement.
 */
const TIMESTAMP_YEARS = "^(1(6[7-9][89]|[7-9][0-9]{2})|2([01][0-9]{2}|2[0-5][0-9]|26[01]))";

/** A day and a time to the minute, then the end or an offset: text DataFusion reads only with seconds. */
const NO_SECONDS = "^([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2})($|[Zz+-])";

/** The first and last instants a nanosecond timestamp holds, in epoch milliseconds. */
const FIRST_INSTANT = -9_223_372_036_854;
const LAST_INSTANT = 9_223_372_036_854;

/** Refuses a time to bind that a nanosecond timestamp cannot hold. */
function checkInstant(epochMs: number): void {
  if (!(epochMs >= FIRST_INSTANT && epochMs <= LAST_INSTANT)) {
    throw new NoviError(
      "invalid-query",
      "InfluxDB holds times from 1677-09-21 to 2262-04-11 only. Use a time within that.",
      { details: { reason: "time-out-of-range" } },
    );
  }
}

/**
 * Lowercase one character to one, as the other engines do: DataFusion's
 * `LOWER` applies Unicode's full mapping, which differs from the simple one
 * for `İ` (two characters) and reads `Σ` at the end of a word as `ς`.
 * Those two are replaced first, by code point.
 */
const lower = (text: Sql): Sql => sql`lower(replace(replace(${text}, 'İ', 'i'), 'Σ', 'σ'))`;

/**
 * Letters whose full uppercase is several letters, which `UPPER` would
 * take apart, and the simple uppercase each has instead (itself, where it
 * has none). Generated from Node's tables, as `case.ts` builds its own.
 */
const UPPER_HELD = (() => {
  const simple = new Map<string, string>([
    ["ß", "ẞ"],
    ["ᾳ", "ᾼ"],
    ["ῃ", "ῌ"],
    ["ῳ", "ῼ"],
    ...[0x1f80, 0x1f90, 0x1fa0].flatMap((start) =>
      Array.from({ length: 8 }, (_, index): [string, string] => [
        String.fromCodePoint(start + index),
        String.fromCodePoint(start + 8 + index),
      ]),
    ),
  ]);
  const held: string[] = [];
  const shown: string[] = [];
  for (let code = 0; code < 0x20000; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const char = String.fromCodePoint(code);
    if ([...char.toUpperCase()].length <= 1) continue;
    held.push(char);
    shown.push(simple.get(char) ?? char);
  }
  // Each held letter becomes a noncharacter followed by a combining mark,
  // one grapheme cluster that `TRANSLATE` replaces whole and `UPPER` leaves
  // alone, then its simple uppercase. U+0345 has an uppercase and is skipped.
  const marks = Array.from({ length: 0x70 }, (_, index) => 0x300 + index).filter(
    (code) => code !== 0x345,
  );
  const stand = held.map((_, index) => `﷐${String.fromCodePoint(marks[index] as number)}`);
  return { held: held.join(""), stand: stand.join(""), shown: shown.join("") };
})();

/**
 * Uppercase one character to one: Unicode's simple uppercase mapping. The
 * letters whose full uppercase is several (`ß`, Greek letters with a
 * subscript iota, ligatures) are set aside before `UPPER` and given their
 * simple uppercase after it.
 */
const upper = (text: Sql): Sql =>
  sql`translate(upper(translate(${text}, ${quoted(UPPER_HELD.held)}, ${quoted(UPPER_HELD.stand)})), ${quoted(UPPER_HELD.stand)}, ${quoted(UPPER_HELD.shown)})`;

/** The folding table without U+0345, a combining mark `TRANSLATE` would join to the letter before it. */
const FOLDED = (() => {
  const from = [...FOLD_FROM];
  const to = [...FOLD_TO];
  const at = from.indexOf("ͅ");
  from.splice(at, 1);
  to.splice(at, 1);
  return { from: from.join(""), to: to.join("") };
})();

/**
 * Unicode simple case folding (see `FOLD_FROM`): `İ` kept, the rest
 * lowered, the folding's own letters replaced, and U+0345, a combining
 * mark, replaced by code point.
 */
function fold(text: Sql): Sql {
  const kept = sql`replace(${text}, ${quoted(FOLD_KEEP.from)}, ${quoted(FOLD_KEEP.to)})`;
  return sql`replace(translate(${lower(kept)}, ${quoted(FOLDED.from)}, ${quoted(FOLDED.to)}), ${quoted("ͅ")}, 'ι')`;
}

/** Whether `text` holds `needle` where asked; no pattern is involved, so `%` and `_` are themselves. */
function textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
  const haystack = caseSensitive ? text : fold(text);
  const pattern = caseSensitive ? needle.sql : fold(needle.sql);
  switch (where) {
    case "contains":
      return sql`(strpos(${haystack}, ${pattern}) > 0)`;
    case "starts":
      return sql`starts_with(${haystack}, ${pattern})`;
    case "ends":
      return sql`ends_with(${haystack}, ${pattern})`;
  }
}

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

/** Whether a type is one of DataFusion's whole-number types. */
const WHOLE = /^U?Int(8|16|32|64)$/;

/**
 * A whole number for arithmetic, as `DECIMAL(38, 0)`: DataFusion keeps
 * arithmetic on a whole-number type in that type and wraps past it, while
 * a decimal's fails past its 38 digits, which no sum, difference, product,
 * or bin of 64-bit numbers reaches.
 */
const wide = (value: Compiled): Sql =>
  value.databaseType !== undefined && /^Decimal(128|256)\(/.test(value.databaseType)
    ? value.sql
    : sql`CAST(${value.sql} AS DECIMAL(38, 0))`;

const WIDE = "Decimal128(38, 0)";

/** Whole numbers widened (`wide`): the result is a `DECIMAL(38, 0)`. */
const wideTagged =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    return written.type === "integer" ? { ...written, databaseType: WIDE } : written;
  };

const arithmetic = widenedArithmetic(wide);

/**
 * Whether a number is a double in the statement: a double, or an exact
 * number a column holds as a double (InfluxDB holds no decimals; a field
 * an administrator marked as one is still a double).
 */
const isDouble = (value: Compiled): boolean =>
  value.type === "float" || /^Float(16|32|64)$/.test(value.databaseType ?? "");

/** The digits after the point of a decimal type (`Decimal128(10, 2)`), where the type is known. */
function decimalScale(value: Compiled): number | undefined {
  const found = /^Decimal(?:128|256)\((\d+),\s*(\d+)\)$/.exec(value.databaseType ?? "");
  return found === null ? undefined : Number(found[2]);
}

/**
 * An aggregate of doubles as DataFusion computes it, for a number the
 * statement holds as a double whatever Novi calls it: a double result, which
 * may be past the range (made missing where it is used).
 */
const doubleAggregate = (name: string, context: CallContext): Compiled => ({
  sql: sql`${raw(name)}(${first(context).sql})`,
  type: context.call.type,
  databaseType: "Float64",
  nonFinite: true,
});

/**
 * Sums of doubles as DataFusion's own; of exact numbers in
 * `DECIMAL(76, s)`: DataFusion's sum wraps past what its type holds without
 * an error, and 76 digits hold more than any table's rows can add up to.
 */
const sum: FunctionWriter = (context) => {
  const value = first(context);
  if (isDouble(value)) return doubleAggregate("SUM", context);
  const scale = value.type === "integer" ? 0 : decimalScale(value);
  if (scale === undefined) {
    return context.unsupported(
      "InfluxDB cannot add up decimals whose type it did not report exactly, so Novi does not offer this sum.",
    );
  }
  return {
    sql: sql`SUM(CAST(${value.sql} AS DECIMAL(76, ${raw(String(scale))})))`,
    type: context.call.type,
    databaseType: `Decimal256(76, ${scale})`,
  };
};

/**
 * `round` of a double, as its shortest text shows it: DataFusion writes a
 * double from 1e16, or below 1e-5, with an exponent, which no decimal
 * reads, so those are taken apart (`9.5e-8` is `9.5` times 10^-8), and a
 * double from 1e16 is a whole number.
 */
function roundDouble(context: CallContext): Compiled {
  const value = first(context).sql;
  const places = roundDigits(context);
  const digits = raw(String(places));
  const text = sql`CAST(${value} AS VARCHAR)`;
  const half = raw(`5e${-places - 1}`);
  // DataFusion computes every branch of a CASE over constants while it
  // plans, so each conversion a branch makes is a TRY_CAST, missing rather
  // than failing where the branch would not be taken.
  // Past 1e38 a double has no digit a `round` of at most ten places below
  // the point can change.
  const whole = sql`CAST(round(TRY_CAST(${value} AS DECIMAL(38, 0)), ${digits}) AS DOUBLE)`;
  // Below one, text with an exponent is `m.mmme-N`: rounding m × 10^-N to
  // `places` is rounding m to `places` - N, written back with the exponent.
  const mantissa = sql`TRY_CAST(split_part(${text}, 'e', 1) AS DECIMAL(38, 20))`;
  const exponent = sql`TRY_CAST(split_part(${text}, 'e', 2) AS BIGINT)`;
  const small = sql`TRY_CAST(CAST(round(${mantissa}, ${digits} + ${exponent}) AS VARCHAR) || 'e' || split_part(${text}, 'e', 2) AS DOUBLE)`;
  // Without an exponent a double's 17 digits end within 16 places from one
  // (it is below 1e16), and within 22 below one (it is at least 1e-5): the
  // decimal holds every digit, so the cast does not round it first.
  const plain = (scale: number) =>
    sql`CAST(round(TRY_CAST(${text} AS DECIMAL(38, ${raw(String(scale))})), ${digits}) AS DOUBLE)`;
  return {
    sql: sql`(CASE WHEN abs(${value}) < ${half} THEN CAST(0 AS DOUBLE) WHEN strpos(${text}, 'e') = 0 AND abs(${value}) < 1 THEN ${plain(37)} WHEN strpos(${text}, 'e') = 0 THEN ${plain(20)} WHEN abs(${value}) < 1 THEN ${small} WHEN abs(${value}) < 1e38 THEN ${whole} ELSE ${value} END)`,
    type: context.call.type,
  };
}

/**
 * The bins of `binWriter`, with whole numbers and decimals computed as
 * decimals (`wide`), and a number held as a double binned as one.
 */
const bin: FunctionWriter = (context) =>
  wideTagged(
    binWriter(
      undefined,
      (value) => (value.type === "integer" ? wide(value) : value.sql),
      (value) => (value.type === "integer" || value.type === "decimal") && !isDouble(value),
    ),
  )(context);

/** A distinct count by `approx_distinct`, which counts whole numbers and text only. */
const approxDistinct: FunctionWriter = (context) => {
  const value = first(context);
  const counted =
    value.type === "integer" && WHOLE.test(value.databaseType ?? "")
      ? value.sql
      : sql`CAST(${value.sql} AS VARCHAR)`;
  return { sql: sql`approx_distinct(${counted})`, type: "integer" };
};

/**
 * Whether a value may be a decimal in the statement: a decimal, a whole
 * number computed as one, or a number constant, which is bound as exact
 * digits where a double would change them (`numberParam`).
 */
const isDecimal = (value: Compiled): boolean =>
  value.type === "decimal" ||
  (value.type === "integer" && /^Decimal/.test(value.databaseType ?? "")) ||
  value.literal?.as === "number" ||
  typeof value.literal?.value === "number";

/**
 * A writer whose values, where one is a double, are all doubles:
 * DataFusion compares a double with a decimal, and picks between them in
 * `COALESCE` and `CASE`, as decimals, and fails on a double past the
 * decimal's range, where every other engine reads the decimal as a double.
 * `values` says which arguments are values (a `CASE`'s conditions are not).
 */
function doublesWin(
  writer: FunctionWriter,
  values: (index: number, count: number) => boolean = () => true,
): FunctionWriter {
  return (context) => {
    const count = context.args.length;
    const mixed =
      context.args.some(
        (arg, index) => values(index, count) && arg.type === "float" && arg.literal === undefined,
      ) && context.args.some((arg, index) => values(index, count) && isDecimal(arg));
    if (!mixed) return writer(context);
    const args = context.args.map((arg, index) =>
      values(index, count) && isDecimal(arg)
        ? { ...arg, sql: sql`CAST(${arg.sql} AS DOUBLE)`, type: "float" as const }
        : arg,
    );
    return writer({ ...context, args });
  };
}

/** A `CASE`'s values: every second argument, and the last of an odd number. */
const caseValue = (index: number, count: number): boolean =>
  index % 2 === 1 || (count % 2 === 1 && index === count - 1);

/**
 * A writer whose number result says it is a double where an argument is
 * one: DataFusion computes a double with a decimal or a whole number as a
 * double, so a sum or a bin of the result knows what it adds up.
 */
const doubleTagged =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    if (written.databaseType !== undefined || written.time !== undefined) return written;
    if (written.type !== "decimal" && written.type !== "float") return written;
    return context.args.some(isDouble) ? { ...written, databaseType: "Float64" } : written;
  };

const writers: Record<string, FunctionWriter> = {
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...Object.fromEntries(
    ["=", "!=", "<", "<=", ">", ">=", "in", "coalesce"].map((name) => [
      name,
      doublesWin(STANDARD_FUNCTIONS[name] as FunctionWriter),
    ]),
  ),
  case: doublesWin(STANDARD_FUNCTIONS.case as FunctionWriter, caseValue),
  "+": wideTagged(arithmetic["+"]),
  "-": wideTagged(arithmetic["-"]),
  "*": wideTagged(arithmetic["*"]),
  abs: wideTagged(arithmetic.abs),
  bin,
  sum,
  avg: (context) =>
    isDouble(first(context))
      ? doubleAggregate("AVG", context)
      : (STANDARD_FUNCTIONS.avg as FunctionWriter)(context),
  lower: (context) => ({ sql: lower(first(context).sql), type: "string" }),
  upper: (context) => ({ sql: upper(first(context).sql), type: "string" }),
  length: (context) => ({ sql: sql`character_length(${first(context).sql})`, type: "integer" }),
  concat: (context) => ({
    sql: sql`concat(${join(
      context.args.map((arg) => arg.sql),
      ", ",
    )})`,
    type: "string",
  }),
  power: (context) => {
    const [base, exponent] = context.args as [Compiled, Compiled];
    const b = sql`CAST(${base.sql} AS DOUBLE)`;
    const e = sql`CAST(${exponent.sql} AS DOUBLE)`;
    // Out of its domain it is missing, as on the other engines (DataFusion gives not a number).
    return {
      sql: sql`power((CASE WHEN (${b} < 0 AND ${e} <> floor(${e})) OR (${b} = 0 AND ${e} < 0) THEN NULL ELSE ${b} END), ${e})`,
      type: "float",
    };
  },
  median: (context) =>
    quantileOf(
      context,
      (value) => sql`median(${value})`,
      (value) => sql`CAST(${value} AS DOUBLE)`,
    ),
  percentile: (context) =>
    quantileOf(
      context,
      (value) =>
        sql`percentile_cont(${param(Number(context.call.options.p), "number")}) WITHIN GROUP (ORDER BY ${value})`,
      (value) => sql`CAST(${value} AS DOUBLE)`,
    ),
  "approx-distinct": approxDistinct,
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") return { sql: sql`CAST(${value.sql} AS DOUBLE)`, type: "float" };
    // Past a double's range, the text reads as missing.
    return {
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN TRY_CAST(btrim(${value.sql}, ${quoted(" \t\r\n")}) AS DOUBLE) END)`,
      type: "float",
    };
  },
  round: (context) => {
    const value = first(context);
    const digits = raw(String(roundDigits(context)));
    if (isDouble(value)) return roundDouble(context);
    // A decimal rounds its halves away from zero; a whole number is rounded as a decimal.
    if (value.type === "integer") {
      return wideTagged(() => ({
        sql: sql`round(${wide(value)}, ${digits})`,
        type: context.call.type,
      }))(context);
    }
    return { sql: sql`round(${value.sql}, ${digits})`, type: context.call.type };
  },
  "to-text": (context) => ({
    sql: sql`CAST(${first(context).sql} AS VARCHAR)`,
    type: "string",
  }),
};

const functions: Record<string, FunctionWriter> = Object.fromEntries(
  Object.entries(writers).map(([name, writer]) => [name, doubleTagged(writer)]),
);

/**
 * A stored double, read as it is stored (made missing where it is not
 * finite, and `-0` made `0`, where it is used: `finite`), and compared with
 * a constant as stored, by the total order DataFusion compares doubles in:
 * not a number is above every number, so `< +∞` leaves it out, and zero's
 * two signs are compared as one. Two stored doubles are not compared as
 * stored, nor one with a list: in that order `-0` is not `0`.
 */
function finiteDouble(column: Sql): StoredRead {
  return {
    sql: column,
    column,
    nonFinite: true,
    present: sql`(${column} > CAST('-inf' AS DOUBLE) AND ${column} < CAST('inf' AS DOUBLE))`,
    compare: (operator, constant) => {
      const value = constant.literal?.value;
      const zero = (typeof value === "number" || typeof value === "string") && Number(value) === 0;
      if (zero) {
        // -0 is below 0 in the total order, and equal to it as a number.
        const below = raw("CAST('-0' AS DOUBLE)");
        const above = raw("CAST(0 AS DOUBLE)");
        const written: Record<Comparison, Sql> = {
          "=": sql`(${column} >= ${below} AND ${column} <= ${above})`,
          "<": sql`(${column} < ${below} AND ${column} > CAST('-inf' AS DOUBLE))`,
          "<=": sql`(${column} <= ${above} AND ${column} > CAST('-inf' AS DOUBLE))`,
          ">": sql`(${column} > ${above} AND ${column} < CAST('inf' AS DOUBLE))`,
          ">=": sql`(${column} >= ${below} AND ${column} < CAST('inf' AS DOUBLE))`,
        };
        return written[operator];
      }
      // As a double: DataFusion would compare the column as the constant's decimal.
      const compared = sql`${column} ${raw(operator)} CAST(${constant.sql} AS DOUBLE)`;
      if (operator === "=") return sql`(${compared})`;
      const bound =
        operator === "<" || operator === "<="
          ? sql`${column} > CAST('-inf' AS DOUBLE)`
          : sql`${column} < CAST('inf' AS DOUBLE)`;
      return sql`(${compared} AND ${bound})`;
    },
  };
}

/** Whether a type holds instants finer than milliseconds (InfluxDB's `time` holds nanoseconds). */
const finerThanMilliseconds = (databaseType: string): boolean =>
  /^Timestamp\((ns|µs|us|Nanosecond|Microsecond)\b/.test(databaseType);

/** InfluxDB's error, by its message (the HTTP API sends no code), as a Novi error. */
function mapError(error: unknown): NoviError {
  const message = String(errorField(error, "message") ?? "");
  if (
    /Arithmetic overflow|out of range|Overflow happened|Cast error: Can't cast value/i.test(message)
  ) {
    return numberOverflow(error);
  }
  if (/RecursionLimitExceeded/i.test(message)) {
    return new NoviError(
      "query-failed",
      "This question is too deeply nested for InfluxDB, which reads a query at most 50 levels deep. Use fewer custom columns built on each other, or ask an administrator to raise InfluxDB's datafusion.sql_parser.recursion_limit.",
      { cause: error },
    );
  }
  if (/Resources exhausted/i.test(message)) {
    return new NoviError(
      "query-failed",
      "InfluxDB ran out of the memory it gives one query. Narrow the question with filters, or group it into fewer rows.",
      { cause: error },
    );
  }
  if (/cancel/i.test(message)) return engineError("query-cancelled", error);
  return engineError("query-failed", error);
}

export const influxdb: Dialect = {
  id: "influxdb",
  displayName: "InfluxDB",
  // Values travel as a JSON object in the request's body, which InfluxDB
  // takes up to 10 MB of (`--max-http-request-size`); the driver refuses a
  // larger request before sending it.
  maxParams: 65_535,
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  namesParams: true,
  bind(index, value, type) {
    const placeholder = `$${index}`;
    if (type === "list") return noList("InfluxDB");
    if (value === null) {
      const types: Record<Exclude<typeof type, "list">, string> = {
        text: "VARCHAR",
        zone: "VARCHAR",
        integer: "BIGINT",
        number: "DOUBLE",
        exact: "DECIMAL(38, 0)",
        boolean: "BOOLEAN",
        date: "DATE",
        local: "TIMESTAMP",
        instant: "TIMESTAMP",
      };
      return { text: `CAST(${placeholder} AS ${types[type]})`, value: null };
    }
    switch (type) {
      case "text":
      case "zone":
        return { text: `CAST(${placeholder} AS VARCHAR)`, value: String(value) };
      case "integer":
        return { text: `CAST(${placeholder} AS BIGINT)`, value };
      case "number": {
        // As text, which reads back as the same double: a JSON number loses
        // zero's sign, and one without a point would be read as a whole number.
        const number = Number(value);
        if (!Number.isFinite(number))
          return { text: `CAST(${placeholder} AS DOUBLE)`, value: null };
        return { text: `CAST(${placeholder} AS DOUBLE)`, value: String(number) };
      }
      case "exact": {
        const text = String(value).trim();
        const scale = scaleOf(text);
        const digits = text
          .replace(/^[-+]/, "")
          .replace(".", "")
          .replace(/^0+(?=\d)/, "");
        if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(text) || digits.length > 38 || scale > 38) {
          throw numberOutOfRange("InfluxDB", text, "up to 38 digits");
        }
        return { text: `CAST(${placeholder} AS DECIMAL(38, ${scale}))`, value: text };
      }
      case "boolean":
        return { text: `CAST(${placeholder} AS BOOLEAN)`, value };
      case "date":
        return { text: `CAST(${placeholder} AS DATE)`, value };
      case "local": {
        const text = String(value);
        checkInstant(Date.parse(`${text.slice(0, 19)}Z`));
        return { text: `CAST(${placeholder} AS TIMESTAMP)`, value: text };
      }
      case "instant": {
        const epoch = Number(value);
        checkInstant(epoch);
        return { text: `CAST(${placeholder} AS TIMESTAMP)`, value: formatLocal(epoch, "UTC") };
      }
    }
  },
  time: {
    read(column, storage, context) {
      // A cast to a column's own type is removed when the statement is
      // planned, so a timestamp is read as it is stored; text an
      // administrator marked as a time is read as that time.
      switch (storage) {
        case "instant":
          return { sql: sql`CAST(${column} AS TIMESTAMP)`, time: "instant" };
        case "local":
          return { sql: sql`CAST(${column} AS TIMESTAMP)`, time: "source-local" };
        case "date":
          return { sql: sql`CAST(${column} AS DATE)`, time: "date" };
        case "iso-text": {
          const local = matches(column, ISO_LOCAL);
          const zoned = matches(column, ISO_ZONED);
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN CAST(substr(${column}, 1, 10) AS DATE) END)`,
              time: "date",
            };
          }
          // Seconds added where the text has none, which DataFusion's cast
          // requires, and the fraction cut to milliseconds, the precision
          // Novi carries; the cast reads `Z` and an offset as that instant.
          const seconds = sql`regexp_replace(${column}, ${quoted(NO_SECONDS)}, '\\1:00\\2')`;
          const cut = sql`regexp_replace(${seconds}, ${quoted(PAST_MILLISECONDS)}, '\\1')`;
          const reading = fromLocal(sql`CAST(${cut} AS TIMESTAMP)`, context.sourceZone);
          const held = matches(column, TIMESTAMP_YEARS);
          return {
            sql: sql`(CASE WHEN NOT ${held} THEN NULL WHEN ${zoned} THEN CAST(${cut} AS TIMESTAMP) WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          // Seconds, with their fraction, as nanoseconds, where a timestamp holds them.
          return {
            sql: sql`(CASE WHEN abs(${column}) < 9223372036 THEN arrow_cast(CAST(floor(CAST(${column} AS DOUBLE) * 1000) AS BIGINT) * 1000000, 'Timestamp(ns)') END)`,
            time: "instant",
          };
        case "epoch-ms":
          return {
            sql: sql`(CASE WHEN abs(${column}) < 9223372036854 THEN arrow_cast(CAST(floor(${column}) AS BIGINT) * 1000000, 'Timestamp(ns)') END)`,
            time: "instant",
          };
      }
    },
    // Not `local`: a wall-clock column near a clock change is compared
    // through `fromLocal` of the stored column, which text marked as a
    // wall-clock time is not. InfluxDB's tables hold no wall-clock column.
    ordered: new Set(["instant", "date", "epoch-seconds", "epoch-ms"]),
    finerThanMilliseconds,
    toLocal,
    fromLocal,
    shownLocal,
    dateToLocal: (date) => sql`CAST(${date} AS TIMESTAMP)`,
    localToDate: (local) => sql`CAST(${local} AS DATE)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return sql`date_trunc(${word(TRUNC_UNITS, unit)}, ${local})`;
      const back = sql`((date_part('dow', ${local}) + 7 - ${weekStart}) % 7)`;
      return sql`(date_trunc('day', ${local}) - ${interval(back, "days")})`;
    },
    part: (local, part) => sql`CAST(date_part(${word(PARTS, part)}, ${local}) AS BIGINT)`,
    addLocal: (local, amount, unit) =>
      sql`(${local} + ${interval(amount, unit === "day" ? "days" : "months")})`,
    addMinutes: (instant, minutes) => sql`(${instant} + ${interval(minutes, "minutes")})`,
    epochSeconds: (value) => sql`date_part('epoch', ${value})`,
    now: () => raw("now()"),
    // An instant goes as the timestamp it is, which the driver reads on
    // UTC; a wall-clock reading as its text, which carries no zone.
    output: (value, time) =>
      time === "source-local" || time === "report-local" ? sql`CAST(${value} AS VARCHAR)` : value,
  },
  orderKey: nullsLast,
  orderByInputs: "subquery",
  storedRead: (column, stored) => {
    if (stored.baseType === "float") return finiteDouble(column);
    if (
      stored.baseType === "datetime" &&
      stored.databaseType !== undefined &&
      finerThanMilliseconds(stored.databaseType)
    ) {
      // Cut to the millisecond, as it is shown: a group, a sort, or the
      // smallest is the time a person sees, and a filter on a time shown
      // compares the stored column with the millisecond it stands for.
      return { sql: sql`date_trunc('millisecond', ${column})`, column };
    }
    return undefined;
  },
  finite,
  overflow: "infinity",
  divide: (a, b) => {
    const [dividend, divisor] = divisionOperands(
      influxdb,
      (value) => sql`CAST(${value} AS DOUBLE)`,
      a,
      b,
    );
    // `abs`, so `-0` is zero too: in DataFusion's order it is below 0.
    return quotientOf(
      dividend,
      divisor,
      b,
      (value) => sql`(CASE WHEN abs(${value}) > 0 THEN ${value} END)`,
    );
  },
  quotient: (a, b) => sql`(CAST(${a} AS DOUBLE) / CAST(${b} AS DOUBLE))`,
  intDivide: (a, b) => sql`(${a} / ${b})`,
  truncate: (value) => sql`CAST(trunc(${value}) AS BIGINT)`,
  toInteger: (value) => sql`CAST(${value} AS BIGINT)`,
  textMatch,
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) =>
    value.time === undefined ? value.sql : influxdb.time.output(value.sql, value.time),
  limit: limitClause,
  mapError,
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: true,
    dollarQuotes: true,
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    placeholders: { question: false, dollarNumber: true, named: ["$"] },
  },
  defaultTemporalStorage: "instant",
  // InfluxDB's timestamps without a zone are instants on UTC, its `time` among them.
  nativeTime: (databaseType) => (/^Timestamp/.test(databaseType) ? "instant" : "source-local"),
};

/** The largest and smallest whole numbers InfluxQL reads exactly: its integers have 64 bits. */
const INT64_MAX = 2n ** 63n - 1n;
const INT64_MIN = -(2n ** 63n);

/**
 * A value as InfluxQL takes it, as a named parameter: text, a 64-bit
 * whole number, a double, or a boolean, and a time as text, which InfluxQL
 * reads as a time where it is compared with `time` (a day as its midnight
 * on UTC). It takes no missing value. A whole number past 2^53 stays its
 * digits, which the driver sends as a JSON number (`kinds` says which),
 * read by InfluxDB as a 64-bit integer.
 */
function influxqlValue(
  value: string | number | boolean | null,
  type: ParamKind,
): string | number | boolean {
  if (value === null) {
    throw new NoviError(
      "invalid-query",
      "InfluxQL takes no missing value as a parameter. Give the variable a value, or put it in an optional clause [[ … ]].",
    );
  }
  switch (type) {
    case "text":
      return String(value);
    case "integer":
    case "number": {
      const number = Number(value);
      if (!Number.isFinite(number))
        throw numberOutOfRange("InfluxQL", String(value), "finite numbers");
      return number;
    }
    case "exact": {
      const text = String(value).trim();
      if (/^[-+]?\d+$/.test(text)) {
        const whole = BigInt(text);
        if (whole >= INT64_MIN && whole <= INT64_MAX) return whole.toString();
      }
      throw numberOutOfRange("InfluxQL", text, "64-bit whole numbers and doubles");
    }
    case "boolean":
      return value === true || value === "true";
    case "date":
      return String(value);
    case "instant": {
      const epoch = Number(value);
      checkInstant(epoch);
      return new Date(epoch).toISOString();
    }
    default:
      throw new NoviError(
        "invalid-query",
        "InfluxQL takes text, numbers, true or false, and times as parameters, and nothing else.",
      );
  }
}

/**
 * InfluxQL, InfluxDB's own query language, as a language its questions may
 * be written in by hand. Strings are `'…'` and names `"…"`, each with a
 * backslash escaping the next character; `/…/` is a regular expression,
 * which no value is ever written into; parameters are named, and Novi
 * names them by number (`$1`). It has no dialect, so it takes value
 * variables and not field filters.
 */
export const influxql: NativeLanguage = {
  id: "influxql",
  displayName: "InfluxQL",
  syntax: {
    optionalClauses: true,
    // Values only: a field filter is a condition a dialect writes, and InfluxQL has none.
    tagKinds: ["value"],
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ['"'],
    identifierBackslash: true,
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    regexes: true,
    placeholders: { question: false, dollarNumber: true, named: ["$"] },
  },
  target: {
    quoteIdentifier: (name) => `"${name.replace(/[\\"]/g, "\\$&")}"`,
    bind: (index, value, type) => ({ text: `$${index}`, value: influxqlValue(value, type) }),
    namesParams: true,
  },
};
