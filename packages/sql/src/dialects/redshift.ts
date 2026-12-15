import { formatLocal, NoviError } from "@novi/core";
import {
  binWriter,
  likePattern,
  powerWriter,
  quantileOf,
  roundDigits,
  roundLarge,
  STANDARD_FUNCTIONS,
  substringBounds,
  widenedArithmetic,
  without,
} from "../compile/functions.ts";
import type { Compiled, Dialect, FunctionWriter, StoredText, TextMatch } from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import { type CharTable, foldTable, lowerTable, upperTable } from "./case.ts";
import {
  dateTrunc,
  doubleDivide,
  doubleQuotient,
  errorField,
  extractPart,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  namedColumns,
  noList,
  nullsLast,
  offsetClause,
  plainOutput,
  quoted,
  quoteWith,
  spaced,
  sqlstateError,
} from "./common.ts";
import { averageBySum, groupArithmetic } from "./doubles.ts";

const INFINITY = raw("CAST('Infinity' AS DOUBLE PRECISION)");
const NEGATIVE_INFINITY = raw("CAST('-Infinity' AS DOUBLE PRECISION)");

/**
 * Amazon Redshift, provisioned and serverless. Redshift speaks PostgreSQL's
 * protocol and much of its SQL, but runs statements that read tables on
 * compute nodes with their own functions and types, so this dialect is
 * written from Redshift's own reference, not from the PostgreSQL dialect.
 * It is tested on PostgreSQL with stand-ins for the Redshift functions
 * PostgreSQL lacks (`test/redshift-stand-ins.ts`), and on a real cluster
 * only when one is given to the tests.
 *
 * Time values are typed by what they are; the session's time zone is UTC
 * (`SETTINGS`), so Redshift converts between its two timestamp types
 * without moving the instant:
 *
 * | Kind | Redshift value |
 * | --- | --- |
 * | `instant` | A `TIMESTAMPTZ`, or a `TIMESTAMP` holding the instant's UTC reading. |
 * | `source-local`, `report-local` | A `TIMESTAMP` whose reading is the wall-clock time. |
 * | `date` | A `DATE`. |
 *
 * Wall-clock times are read as instants with `CONVERT_TIMEZONE` from UTC
 * only, the direction that has one answer at a clock change (see
 * `fromLocal`). Functions that run only on the leader node (`SUBSTR`, `LOG`,
 * `NOW`, `GENERATE_SERIES`) fail on a statement that reads a table, and are
 * not used.
 */

/**
 * The settings every run's session has, which the driver sets in its
 * transaction:
 *
 * - `timezone`: `TIMESTAMP` and `TIMESTAMPTZ` convert without moving an
 *   instant.
 * - `extra_float_digits`: a double arrives as it is stored (17 significant
 *   digits). A `REAL`'s 8 do not always identify it, so results send it
 *   as the double that is exactly its value. How a number shows and what
 *   `round` means do not depend on it.
 * - `enable_numeric_rounding`: a decimal cast to an integer or a smaller
 *   scale is rounded, as on other engines, not truncated.
 * - `enable_case_sensitive_identifier`: a quoted name is the name exactly as
 *   the catalog holds it, upper case included.
 */
const SETTINGS = {
  timezone: "UTC",
  extra_float_digits: 2,
  enable_numeric_rounding: "on",
  enable_case_sensitive_identifier: "true",
} as const;

/**
 * A constant of Novi's own as SQL text. Redshift reads a backslash in a
 * string as an escape, so a constant holding one would not read as written;
 * none does, and one that did is a programming error.
 */
function literal(text: string): Sql {
  if (text.includes("\\")) throw new Error("A Redshift constant must not hold a backslash.");
  return quoted(text);
}

const zone = (name: string): Sql => param(name, "zone");

/** An instant (a `TIMESTAMP` UTC reading or a `TIMESTAMPTZ`) as the reading of `zone`'s clock. */
const reading = (instant: Sql, at: Sql): Sql => sql`CONVERT_TIMEZONE('UTC', ${at}, ${instant})`;

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`. Redshift does not document what `AT TIME ZONE`
 * or `CONVERT_TIMEZONE` from a zone give for a reading a clock change skips
 * or shows twice, so the instant is found with conversions from UTC alone:
 * the reading read with the offset a day before (`first`) and a day after
 * (`second`). Away from a change they agree. When clocks go back, `first`
 * is the first of two instants while it still shows the reading; when they
 * go forward, a skipped reading shows on neither, and `first` is the
 * reading with the offset before the change.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const { first, second } = readWithOffsets(local, name);
  const at = zone(name);
  return sql`(CASE WHEN ${reading(first, at)} <> ${local} AND ${reading(second, at)} = ${local} THEN ${second} ELSE ${first} END)`;
}

/** `local` read with the offset a day before (`first`) and a day after (`second`), as `fromLocal` says. */
function readWithOffsets(local: Sql, name: string): { first: Sql; second: Sql } {
  const at = zone(name);
  const offset = (instant: Sql) => sql`DATEDIFF('second', ${instant}, ${reading(instant, at)})`;
  const back = (seconds: Sql) => sql`DATEADD('second', CAST(- ${seconds} AS INTEGER), ${local})`;
  return {
    first: back(offset(sql`DATEADD('day', -1, ${local})`)),
    second: back(offset(sql`DATEADD('day', 1, ${local})`)),
  };
}

/**
 * `TimeDialect.shownLocal`, with conversions from UTC alone, as
 * `fromLocal`. A reading `second` shows is one the zone shows (its second
 * instant when it shows it twice). Any other is one it skips, or one in
 * the day before a change, where `second` has the offset after the change;
 * `first` has the offset before, so it shows the reading in the second
 * case and the reading past the change in the first.
 */
function shownLocal(local: Sql, name: string): Sql {
  const { first, second } = readWithOffsets(local, name);
  const at = zone(name);
  return sql`(CASE WHEN ${reading(second, at)} = ${local} THEN ${local} ELSE ${reading(first, at)} END)`;
}

const EPOCH = raw("TIMESTAMP '1970-01-01 00:00:00'");

/** Seconds since 1970 as an instant's UTC reading. */
const fromEpochSeconds = (seconds: Sql): Sql => sql`(${EPOCH} + ${seconds} * INTERVAL '1 second')`;

/** The offset at the end of ISO text, in minutes east of UTC; `Z` is 0. */
function isoOffsetMinutes(text: Sql): Sql {
  // Redshift gives empty text where PostgreSQL gives NULL for no match.
  const offset = sql`COALESCE(NULLIF(REGEXP_SUBSTR(${text}, '[+-][0-9]{2}(:?[0-9]{2})?$'), ''), '+00')`;
  const digits = sql`REPLACE(SUBSTRING(${offset} FROM 2), ':', '')`;
  const minutes = sql`(CAST(LEFT(${digits}, 2) AS INTEGER) * 60 + (CASE WHEN CHAR_LENGTH(${digits}) = 4 THEN CAST(RIGHT(${digits}, 2) AS INTEGER) ELSE 0 END))`;
  return sql`(CASE WHEN LEFT(${offset}, 1) = '-' THEN - ${minutes} ELSE ${minutes} END)`;
}

/**
 * ISO text without its offset as a `TIMESTAMP`: `T` written as a space, and
 * a fraction cut to milliseconds, the precision Novi carries, so a cast
 * never rounds it up.
 */
const isoReading = (text: Sql): Sql =>
  sql`CAST(LEFT(TRANSLATE(${text}, 'T', ' '), 23) AS TIMESTAMP)`;

const ADD_UNITS = { hour: "'hour'", day: "'day'", month: "'month'" } as const;

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

/** Characters replaced one by one by a table of Novi's, which holds no quote or backslash. */
const translate = (text: Sql, table: CharTable): Sql =>
  sql`TRANSLATE(${text}, ${literal(table.from)}, ${literal(table.to)})`;

/** Unicode's simple case folding, by Node's tables (Redshift's own are not documented). */
const fold = (text: Sql): Sql => translate(text, foldTable());

/**
 * Text under the case-sensitive collation. No cast with a length: a
 * finished pattern is longer than its needle, and a cast would cut it.
 */
const caseSensitive = (text: Sql): Sql => sql`COLLATE(${text}, 'case_sensitive')`;

/**
 * Whether `text` holds `needle` where asked, compared case-sensitively
 * whatever the column's or database's collation: both sides under the
 * same collation (Redshift refuses to compare a case-sensitive operand
 * with a case-insensitive one), and, when case is to be ignored, after
 * both are folded here, so the database folds nothing of its own. A
 * `CHAR` column arrives without its padding (`storedText`).
 */
function textMatch(text: Sql, needle: Compiled, where: TextMatch, withCase: boolean): Sql {
  const side = withCase ? caseSensitive : (value: Sql) => caseSensitive(fold(value));
  const pattern = likePattern(needle, where, redshift);
  return sql`(${side(text)} LIKE ${side(pattern)} ESCAPE '!')`;
}

/** A value as text, as Redshift writes it; Redshift does not cast a boolean to text. */
function asText(value: Compiled): Sql {
  if (value.type === "string") return value.sql;
  if (value.type === "boolean") {
    return sql`(CASE WHEN ${value.sql} THEN 'true' WHEN NOT ${value.sql} THEN 'false' END)`;
  }
  if (value.type === "float") {
    // As Redshift shows a double, its 15 significant digits, not the 17 it is sent with.
    const shown = sql`RTRIM(RTRIM(CAST(${fifteenDigits(value.sql)} AS VARCHAR(64)), '0'), '.')`;
    return sql`(CASE WHEN ABS(${value.sql}) >= 0.0001 AND ABS(${value.sql}) < 1000000000000000 THEN ${shown} ELSE CAST(${value.sql} AS VARCHAR(65535)) END)`;
  }
  return sql`CAST(${value.sql} AS VARCHAR(65535))`;
}

/** The whitespace `to-number` allows around a number. */
const SPACE = " \t\r\n";

/**
 * Text read as a double by the grammar of `to-number`. Redshift fails a
 * statement that casts text outside a double's range, so the text's order
 * of magnitude is read from its digits first: a number past the largest
 * double is missing, and one below the smallest is zero, as on other
 * engines.
 */
function toNumber(text: Sql): Sql {
  const trimmed = sql`BTRIM(${text}, ${literal(SPACE)})`;
  // Each pattern can match once, so Redshift's REGEXP_REPLACE (every match)
  // and PostgreSQL's (the first) agree.
  const mantissa = sql`REGEXP_REPLACE(REGEXP_REPLACE(${trimmed}, '[eE].*$', ''), '^[-+]', '')`;
  const exponent = sql`(CASE WHEN ${trimmed} ~ '[eE]' THEN CAST(REGEXP_REPLACE(${trimmed}, '^.*[eE]', '') AS INTEGER) ELSE 0 END)`;
  const digits = sql`REPLACE(${mantissa}, '.', '')`;
  const significant = sql`LTRIM(${digits}, '0')`;
  const whole = sql`(CASE WHEN POSITION('.' IN ${mantissa}) > 0 THEN POSITION('.' IN ${mantissa}) - 1 ELSE CHAR_LENGTH(${mantissa}) END)`;
  // The number lies in [10^(m-1), 10^m).
  const magnitude = sql`(${whole} - (CHAR_LENGTH(${digits}) - CHAR_LENGTH(${significant})) + ${exponent})`;
  const zero = raw("CAST(0 AS DOUBLE PRECISION)");
  return sql`(CASE WHEN NOT (${text} ~ ${literal(NUMBER_GRAMMAR)}) THEN NULL WHEN ${significant} = '' THEN ${zero} WHEN ${magnitude} > 309 OR (${magnitude} = 309 AND RTRIM(${significant}, '0') > '17976931348623157') THEN NULL WHEN ${magnitude} < -323 THEN ${zero} ELSE CAST(${trimmed} AS DOUBLE PRECISION) END)`;
}

/**
 * A continuous percentile of a number, as a double. The fraction is a
 * constant (Redshift takes no other) checked to be a number from 0 to 1.
 * Redshift computes in one statement only percentiles and medians of the
 * same value.
 */
function percentile(fraction: number): FunctionWriter {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new Error(`A percentile is a number from 0 to 1, not ${fraction}.`);
  }
  return (context) =>
    quantileOf(
      context,
      (value) => sql`PERCENTILE_CONT(${raw(String(fraction))}) WITHIN GROUP (ORDER BY ${value})`,
      (value) => sql`CAST(${value} AS DOUBLE PRECISION)`,
    );
}

/**
 * A whole number as a `BIGINT`. Redshift keeps arithmetic on `SMALLINT`s
 * and `INTEGER`s in their own type, and fails a statement whose result does
 * not fit it, where other engines give the number.
 */
const wide = (value: Compiled): Sql =>
  value.type === "integer" ? sql`CAST(${value.sql} AS BIGINT)` : value.sql;

/**
 * A double from 0.0001 up to 10^15 as a decimal of its 15 significant
 * digits, as Redshift shows it: rounded to as many places as leave 15
 * digits, by its magnitude, whatever `extra_float_digits` says.
 */
function fifteenDigits(value: Sql): Sql {
  const exact = sql`CAST(${value} AS DECIMAL(38, 18))`;
  const branches: Sql[] = [];
  for (let power = 14; power >= -4; power--) {
    const places = 14 - power;
    branches.push(
      sql`WHEN ABS(${value}) >= ${raw(`1e${power}`)} THEN ROUND(${exact}, ${raw(String(places))})`,
    );
  }
  return sql`(CASE ${join(branches, " ")} END)`;
}

const functions: Record<string, FunctionWriter> = {
  // Redshift's VAR_SAMP and STDDEV_SAMP make no promise of a numerically
  // stable computation, and a stable one cannot be written in one aggregate
  // (aggregates and window functions cannot be nested), so neither is offered.
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...groupArithmetic(widenedArithmetic(wide)),
  bin: binWriter(undefined, wide),
  lower: (context) => ({ sql: translate(first(context).sql, lowerTable()), type: "string" }),
  upper: (context) => ({ sql: translate(first(context).sql, upperTable()), type: "string" }),
  length: (context) => ({ sql: sql`CHAR_LENGTH(${first(context).sql})`, type: "integer" }),
  substring: (context) => {
    // SUBSTR runs only on the leader node.
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const { begin, count } = substringBounds(context, start, length);
    return {
      sql:
        count === undefined
          ? sql`SUBSTRING(${text.sql} FROM ${begin})`
          : sql`SUBSTRING(${text.sql} FROM ${begin} FOR ${count})`,
      type: "string",
    };
  },
  concat: (context) => ({
    // Redshift's CONCAT takes two values and is missing when either is.
    sql: sql`(${join(
      context.args.map((arg) => sql`COALESCE(${asText(arg)}, '')`),
      " || ",
    )})`,
    type: "string",
  }),
  "to-text": (context) => ({ sql: asText(first(context)), type: "string" }),
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") {
      return { sql: sql`CAST(${value.sql} AS DOUBLE PRECISION)`, type: "float" };
    }
    return { sql: toNumber(value.sql), type: "float" };
  },
  round: (context) => {
    // Decimals round halves away from zero. A double is rounded as it is
    // written (its 15 significant digits, read as a decimal) where that text
    // has no exponent; elsewhere the double itself is rounded.
    const value = first(context);
    const digits = raw(String(roundDigits(context)));
    const type = context.call.type;
    let rounded: Sql;
    if (value.type === "float") {
      const written = fifteenDigits(value.sql);
      const large = roundLarge(
        value.sql,
        roundDigits(context),
        sql`ROUND(${value.sql}, ${digits})`,
      );
      rounded = sql`(CASE WHEN ABS(${value.sql}) >= 0.0001 AND ABS(${value.sql}) < 1000000000000000 THEN CAST(ROUND(${written}, ${digits}) AS DOUBLE PRECISION) WHEN ABS(${value.sql}) >= 1e19 THEN ${large} ELSE ROUND(${value.sql}, ${digits}) END)`;
    } else if (value.type === "integer") {
      rounded = sql`ROUND(CAST(${value.sql} AS DECIMAL(19, 0)), ${digits})`;
    } else {
      rounded = sql`ROUND(${value.sql}, ${digits})`;
    }
    if (type === "integer") rounded = sql`CAST(${rounded} AS BIGINT)`;
    else if (type === "float") rounded = sql`CAST(${rounded} AS DOUBLE PRECISION)`;
    return { sql: rounded, type };
  },
  // LN runs only on the leader node; DLN on every node.
  power: powerWriter("DLN"),
  log: (context) => {
    // LOG runs only on the leader node; DLOG10 on every node.
    const value = first(context).sql;
    return { sql: sql`DLOG10(CASE WHEN ${value} > 0 THEN ${value} END)`, type: "float" };
  },
  // AVG of whole numbers is a whole number in Redshift, and of decimals keeps their scale.
  avg: (context) => ({
    sql: sql`AVG(CAST(${first(context).sql} AS DOUBLE PRECISION))`,
    type: "float",
  }),
  median: percentile(0.5),
  percentile: (context) => percentile(Number(context.call.options.p))(context),
  "approx-distinct": (context) => ({
    sql: sql`APPROXIMATE COUNT(DISTINCT ${first(context).sql})`,
    type: "integer",
  }),
};

/** Redshift's padded text types, as `format_type` names them. */
const PADDED = /^(?:character|bpchar|char|nchar)(?:\(|$)/i;

/**
 * A `CHAR` column read as text without the spaces it is padded with, as a
 * `VARCHAR` (a column's value is at most 65,535 bytes, so the cast cuts
 * nothing). Redshift ignores trailing spaces when it compares text, so one
 * value compares with the column as stored.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (!PADDED.test(databaseType)) return undefined;
  return {
    sql: sql`CAST(${column} AS VARCHAR(65535))`,
    column,
    key: "bpchar",
    equals: (value) => sql`(${column} = ${value})`,
  };
}

/** Aggregates Redshift computes by sorting the value (`WITHIN GROUP`). */
const SORTED = ["median", "percentile"];
/** Aggregates of distinct values. */
const DISTINCT = ["count-distinct", "approx-distinct"];

/** Redshift refuses a statement with a sorted aggregate and an aggregate of distinct values. */
function aggregateConflict(functions: ReadonlySet<string>): [string, string] | undefined {
  const sorted = SORTED.find((name) => functions.has(name));
  const distinct = DISTINCT.find((name) => functions.has(name));
  return sorted !== undefined && distinct !== undefined ? [sorted, distinct] : undefined;
}

/** The largest digits, without the point, a `DECIMAL` of 19 digits holds: Redshift keeps it in 64 bits. */
const INT64_MAX = 9_223_372_036_854_775_807n;

/** Digits as text (`-12.50`) as the precision and scale of the `DECIMAL` that holds them exactly. */
function decimalOf(text: string): { precision: number; scale: number } | null {
  const match = /^[-+]?([0-9]+)(?:[.]([0-9]+))?$/.exec(text.trim());
  if (match === null) return null;
  const whole = (match[1] as string).replace(/^0+/, "");
  const fraction = match[2] ?? "";
  const scale = fraction.length;
  let precision = Math.max(1, whole.length + scale);
  // Up to 19 digits are a 64-bit whole number, which 19 digits can exceed.
  if (precision === 19 && BigInt(whole + fraction) > INT64_MAX) precision = 20;
  // Redshift holds 38 digits, at most 37 of them after the point.
  return precision > 38 || scale > 37 ? null : { precision, scale };
}

/** Redshift's error for sort-based aggregates of different values in one statement. */
const SORT_AGGREGATES = /within group ORDER BY clauses for aggregate functions must be the same/i;

export const redshift: Dialect = {
  id: "redshift",
  displayName: "Amazon Redshift",
  // The protocol's count of parameters is a 16-bit number.
  maxParams: 32_767,
  maxStatementBytes: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  freeOrder: null,
  maxInList: 10_000,
  // No fence: the only ones Redshift's planner is known to respect (LIMIT,
  // OFFSET) make it gather a subquery's rows in one place.
  fence: null,
  mergesSubqueries: true,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Equality and order by Redshift's collation (trailing spaces, `CASE_INSENSITIVE`).
  departures: new Set(["text-order", "text-equality", "case"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  namesParams: true,
  bind(index, value, type) {
    const placeholder = `$${index}`;
    switch (type) {
      case "text":
      case "zone":
        // VARCHAR alone is 256 bytes in Redshift; text is cast to the most a VARCHAR holds.
        return { text: `CAST(${placeholder} AS VARCHAR(65535))`, value };
      case "integer":
        return { text: `CAST(${placeholder} AS BIGINT)`, value };
      case "number": {
        // A decimal where the number's shortest digits fit one, so a decimal
        // column compared with it is compared as stored; a double otherwise.
        const decimal = typeof value === "number" ? decimalOf(String(value)) : null;
        if (decimal === null) return { text: `CAST(${placeholder} AS DOUBLE PRECISION)`, value };
        return {
          text: `CAST(${placeholder} AS DECIMAL(${decimal.precision}, ${decimal.scale}))`,
          value: String(value),
        };
      }
      case "exact": {
        // DECIMAL without a precision is DECIMAL(18, 0) in Redshift.
        const decimal = decimalOf(String(value));
        if (decimal === null) {
          throw numberOutOfRange(
            "Amazon Redshift",
            String(value),
            "at most 38 digits, 37 of them after the point",
          );
        }
        return {
          text: `CAST(${placeholder} AS DECIMAL(${decimal.precision}, ${decimal.scale}))`,
          value,
        };
      }
      case "boolean":
        return { text: `CAST(${placeholder} AS BOOLEAN)`, value };
      case "date":
        return { text: `CAST(${placeholder} AS DATE)`, value };
      case "local":
        return { text: `CAST(${placeholder} AS TIMESTAMP)`, value: spaced(String(value)) };
      case "instant":
        return {
          text: `CAST(${placeholder} AS TIMESTAMPTZ)`,
          value: `${spaced(formatLocal(value as number, "UTC"))}+00`,
        };
      case "list":
        return noList("Amazon Redshift");
    }
  },
  time: {
    read(column, storage, context) {
      switch (storage) {
        case "instant":
          return { sql: column, time: "instant" };
        case "local":
          return { sql: column, time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text": {
          const local = sql`(${column} ~ ${literal(ISO_LOCAL)})`;
          const zoned = sql`(${column} ~ ${literal(ISO_ZONED)})`;
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN CAST(LEFT(${column}, 10) AS DATE) END)`,
              time: "date",
            };
          }
          const written = sql`REGEXP_REPLACE(${column}, '(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$', '')`;
          const instant = sql`DATEADD('minute', CAST(- ${isoOffsetMinutes(column)} AS INTEGER), ${isoReading(written)})`;
          const reading = fromLocal(isoReading(column), context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          return {
            sql: fromEpochSeconds(sql`CAST(${column} AS DOUBLE PRECISION)`),
            time: "instant",
          };
        case "epoch-ms":
          return {
            sql: fromEpochSeconds(sql`CAST(${column} AS DOUBLE PRECISION) / 1000`),
            time: "instant",
          };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    // Every TIMESTAMP and TIMESTAMPTZ holds microseconds.
    finerThanMilliseconds: () => true,
    storedInstant: null,
    // Not run against a Redshift server: a place stops at a time and counts the rows at it.
    exactTime: null,
    zoneRange: null,
    // A TIMESTAMP holding UTC readings is compared with readings, not converted to TIMESTAMPTZ.
    instantAs: (type) =>
      /^timestamp(?:\(\d+\))?(?: without time zone)?$/i.test(type) ? "local" : "instant",
    toLocal: (instant, name) =>
      name === "UTC" ? sql`CAST(${instant} AS TIMESTAMP)` : reading(instant, zone(name)),
    fromLocal,
    shownLocal,
    dateToLocal: (date) => sql`CAST(${date} AS TIMESTAMP)`,
    localToDate: (local) => sql`CAST(${local} AS DATE)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return dateTrunc(unit, local);
      const back = sql`((CAST(EXTRACT(DOW FROM ${local}) AS INTEGER) + 7 - ${weekStart}) % 7)`;
      return sql`DATEADD('day', CAST(- ${back} AS INTEGER), DATE_TRUNC('day', ${local}))`;
    },
    part: extractPart,
    addLocal: (local, amount, unit) =>
      sql`DATEADD(${word(ADD_UNITS, unit)}, CAST(${amount} AS INTEGER), ${local})`,
    addMinutes: (instant, minutes) =>
      sql`DATEADD('minute', CAST(${minutes} AS INTEGER), ${instant})`,
    // Microseconds are counted exactly; a double would not hold them past 2^53.
    epochMilliseconds: (value) => sql`FLOOR(DATEDIFF('microsecond', ${EPOCH}, ${value}) / 1000.0)`,
    epochSeconds: (value) => sql`(DATEDIFF('microsecond', ${EPOCH}, ${value}) / 1000000.0)`,
    now: () => raw("GETDATE()"),
    // Instants reach the driver as TIMESTAMPTZ, with their offset.
    output: (value, time) => (time === "instant" ? sql`CAST(${value} AS TIMESTAMPTZ)` : value),
  },
  aggregateConflict,
  orderKey: nullsLast,
  divide: (a, b) => doubleDivide(redshift, a, b),
  quotient: doubleQuotient,
  // DIV() is not in Redshift; whole numbers divided are truncated toward zero.
  intDivide: (a, b) => sql`(CAST(${a} AS BIGINT) / CAST(${b} AS BIGINT))`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch,
  storedText,
  storedRead: (column, stored) =>
    stored.baseType === "float" ? finiteRead(column, NEGATIVE_INFINITY, INFINITY) : undefined,
  finite: (value) =>
    sql`(CASE WHEN ${value} > ${NEGATIVE_INFINITY} AND ${value} < ${INFINITY} THEN ${value} END)`,
  overflow: "error",
  double: (value) => sql`CAST(${value} AS DOUBLE PRECISION)`,
  // As PostgreSQL's, Redshift's average of doubles may keep their squares.
  expansions: { avg: averageBySum },
  // IS TRUE is accepted only in a WHERE clause.
  definite: (condition, negate) =>
    negate ? sql`(NOT COALESCE(${condition}, FALSE))` : sql`COALESCE(${condition}, FALSE)`,
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  // A REAL arrives with eight digits, which do not always identify it; as a
  // DOUBLE PRECISION, its exact value, it arrives with seventeen.
  output: (value) =>
    value.type === "float" && value.time === undefined
      ? sql`CAST(${value.sql} AS DOUBLE PRECISION)`
      : plainOutput(redshift, value),
  limit: limitClause,
  offset: offsetClause,
  keyTypes: [
    { baseType: "float", pattern: "double precision|float8", group: "double" },
    { baseType: "integer", pattern: "smallint|integer|bigint|int[248]", group: "whole" },
    {
      baseType: "decimal",
      pattern: "(?:numeric|decimal)(?:\\(\\d+,\\s*\\d+\\))?",
      group: "same",
      identical: true,
    },
    {
      baseType: "string",
      pattern: "(?:character varying|varchar)(?:\\(\\d+\\))?",
      group: "text",
      text: true,
    },
    { baseType: "boolean", pattern: "boolean|bool", group: "flag" },
    { baseType: "date", pattern: "date", group: "day" },
    {
      baseType: "datetime",
      pattern: "timestamp|timestamp without time zone|timestamptz|timestamp with time zone",
      group: "same",
      identical: true,
    },
  ],
  keyText: (field, key) =>
    sql`(${caseSensitive(field)} = ${caseSensitive(key)} AND OCTET_LENGTH(${field}) = OCTET_LENGTH(${key}))`,
  textOrderTotal: false,
  // A collation may set case aside, and text compares without its trailing blanks; it is not
  // written by its bytes here.
  textBytes: null,
  // Keep final spaces inside the compared text. This expression belongs
  // to the grouping, never to an index on the stored column.
  groupedText: { order: (text) => caseSensitive(sql`(${text} || CHR(1))`) },
  // No order is free: a sort key's order is still a sort of every row
  // read, where a limit with no order stops the scan.
  mapError(error) {
    const state = String(errorField(error, "code") ?? "");
    const message = String(errorField(error, "message") ?? "");
    const details =
      state === "" ? { cause: error } : { cause: error, details: { sqlstate: state } };
    if (state === "42501" || /permission denied/i.test(message)) {
      return new NoviError(
        "forbidden",
        "The database user Novi signs in with may not read this. Ask the database's administrator to grant it.",
        details,
      );
    }
    if (SORT_AGGREGATES.test(message)) {
      return new NoviError(
        "query-failed",
        "Redshift computes medians and percentiles of only one value per step of a question. Keep those of one column, or put the others in a question of their own.",
        details,
      );
    }
    // A statement past statement_timeout is "canceled on user's request" too;
    // the driver knows which of its own limits stopped a run.
    return sqlstateError(error, (text) =>
      /WLM timeout|timed out|timeout/i.test(text) ? "query-timeout" : "query-cancelled",
    );
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    // Redshift reads backslash escapes in every string.
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: true,
    identifierCase: "lower",
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    executableComments: false,
    placeholders: { question: false, dollarNumber: true, named: [] },
  },
  defaultTemporalStorage: "instant",
  nativeColumns: namedColumns,
  nativeTimes: [
    { pattern: /^(?:timestamptz|timestamp with time zone)$/i, time: "instant" },
    { pattern: /^(?:timestamp|timestamp without time zone)$/i, time: "source-local" },
  ],
  session: { settings: SETTINGS },
};
