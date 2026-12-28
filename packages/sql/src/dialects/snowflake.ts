import { type BaseType, formatLocal, NoviError } from "@novi/core";
import {
  binWriter,
  powerWriter,
  quantileOf,
  roundDigits,
  STANDARD_FUNCTIONS,
  substringBounds,
  without,
} from "../compile/functions.ts";
import type {
  CallContext,
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredRead,
  StoredText,
} from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import { type CharTable, foldTable, lowerTable, upperTable } from "./case.ts";
import {
  countWithin,
  dateTrunc,
  doubleQuotient,
  engineError,
  errorField,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  likeMatch,
  limitClause,
  NUMBER_GRAMMAR,
  namedColumns,
  noList,
  nullsLast,
  numberOverflow,
  offsetClause,
  plainOutput,
  quoted,
  quoteWith,
  spaced,
} from "./common.ts";
import {
  fifteenDigitText,
  type RoundedTo,
  roundFifteenDigits,
  roundSmallDigits,
} from "./shown-doubles.ts";
import { divideDoubles, exactWriters, holdsDigits, isDecfloat } from "./snowflake-exact.ts";
import { readingToUtc, shownReading, zoneReading } from "./utc-conversions.ts";

/**
 * Snowflake, written from its SQL reference
 * (docs.snowflake.com/en/sql-reference); no statement here has run on an
 * account. Its tests run what the statements mean on DuckDB, with macros
 * for the functions DuckDB lacks (`test/engines/snowflake-stand-ins.ts`),
 * and on an account only where one is given to them.
 *
 * Time values are typed by what they are; the session's time zone is UTC
 * (`SETTINGS`), so an instant's UTC reading and the instant convert into
 * each other by a cast:
 *
 * | Kind | Snowflake value |
 * | --- | --- |
 * | `instant` | A `TIMESTAMP_LTZ`. |
 * | `source-local`, `report-local` | A `TIMESTAMP_NTZ` whose reading is the wall-clock time. |
 * | `date` | A `DATE`. |
 *
 * A `TIMESTAMP_TZ` column is read as the `TIMESTAMP_LTZ` of the same instant,
 * since a cast of one to a `TIMESTAMP_NTZ` keeps its own offset's reading. How
 * `CONVERT_TIMEZONE` reads a wall-clock time a clock change skips or shows
 * twice is not documented, so only conversions from UTC are used
 * (`utc-conversions.ts`).
 *
 * Session parameters an administrator may set for an account or a user, and
 * the SQL API does not let a statement set, change what some functions mean
 * (`WEEK_START`, `TIMESTAMP_TYPE_MAPPING`, the input and output formats of
 * dates and times). None is relied on: weeks are counted from ISO days,
 * types are named in full, and every format is written out.
 */

/**
 * The parameters every statement runs with, which the driver sends with it:
 * `timezone`, so a time without a zone and an instant convert without
 * moving. It is among the few the SQL API lets a statement set.
 */
const SETTINGS = { timezone: "UTC" } as const;

const INFINITY = raw("CAST('inf' AS FLOAT)");
const NEGATIVE_INFINITY = raw("CAST('-inf' AS FLOAT)");

/** The widest whole number: 38 digits. Arithmetic past them fails, never wraps. */
const WHOLE = "NUMBER(38, 0)";
const whole = (value: Sql): Sql => sql`CAST(${value} AS ${raw(WHOLE)})`;
const double = (value: Sql): Sql => sql`CAST(${value} AS FLOAT)`;

/** The milliseconds since 1970 of years 1 to 9999, those a timestamp's text shows with four digits. */
const COUNTS = [-62_135_596_800_000, 253_402_300_800_000] as const;

/** How times are written as text and read from it, so no parameter of the session decides. */
const DAY = raw("'YYYY-MM-DD'");
const READING = raw("'YYYY-MM-DD HH24:MI:SS.FF3'");
/** As Snowflake shows an instant unless told otherwise. */
const INSTANT_SHOWN = raw("'YYYY-MM-DD HH24:MI:SS.FF3 TZHTZM'");

/**
 * A constant of Novi's own as SQL text. Snowflake reads a backslash in a
 * string as an escape, so a constant holding one would not read as written;
 * none does, and one that did is a programming error.
 */
function literal(text: string): Sql {
  if (text.includes("\\")) throw new Error("A Snowflake constant must not hold a backslash.");
  return quoted(text);
}

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

/** Characters replaced one by one by a table of Novi's, which holds no quote or backslash. */
const translate = (text: Sql, table: CharTable): Sql =>
  sql`TRANSLATE(${text}, ${literal(table.from)}, ${literal(table.to)})`;

/** Unicode's simple case folding, by Node's tables (Snowflake does not document its own). */
const fold = (text: Sql): Sql => translate(text, foldTable());

/** An instant's UTC reading, as a `TIMESTAMP_NTZ`. */
const utcReading = (instant: Sql): Sql => sql`CAST(${instant} AS TIMESTAMP_NTZ)`;
/** The instant whose UTC reading a `TIMESTAMP_NTZ` holds. */
const fromUtcReading = (reading: Sql): Sql => sql`CAST(${reading} AS TIMESTAMP_LTZ)`;

const fromLocal = (local: Sql, zone: string): Sql => fromUtcReading(readingToUtc(local, zone));

/** 1970-01-01 as a reading: a number converts by UTC whatever the session's zone. */
const EPOCH = raw("TO_TIMESTAMP_NTZ(0)");

/**
 * The boundaries of `unit` between 1970 and a time. `DATEDIFF` reads only the
 * parts of a time down to its unit, and cuts what is finer rather than
 * round it, so a time before 1970 counts down to the start of its unit.
 */
const since1970 = (unit: "'millisecond'" | "'microsecond'", value: Sql): Sql =>
  sql`DATEDIFF(${raw(unit)}, ${EPOCH}, ${utcReading(value)})`;

/** Microseconds since 1970 as an instant. */
const fromMicroseconds = (count: Sql): Sql => sql`TO_TIMESTAMP_LTZ(${whole(count)}, 6)`;

/** Text that matches a whole pattern: Snowflake anchors it at both ends itself. */
const matches = (text: Sql, pattern: string): Sql => sql`REGEXP_LIKE(${text}, ${literal(pattern)})`;

/** The offset at the end of ISO text, in minutes east of UTC; `Z` is 0. */
function isoOffsetMinutes(text: Sql): Sql {
  const offset = sql`COALESCE(REGEXP_SUBSTR(${text}, '[+-][0-9]{2}(:?[0-9]{2})?$'), '+00')`;
  const digits = sql`REPLACE(SUBSTR(${offset}, 2), ':', '')`;
  const minutes = sql`(TRY_TO_NUMBER(LEFT(${digits}, 2)) * 60 + (CASE WHEN LENGTH(${digits}) = 4 THEN TRY_TO_NUMBER(RIGHT(${digits}, 2)) ELSE 0 END))`;
  return sql`(CASE WHEN LEFT(${offset}, 1) = '-' THEN - ${minutes} ELSE ${minutes} END)`;
}

/** What a day needs after it to be a time to the millisecond. */
const REST_OF_READING = "0001-01-01 00:00:00.000";

/**
 * ISO text without its offset as a `TIMESTAMP_NTZ`: `T` written as a space,
 * what it leaves out filled in with zeros, and a fraction cut to
 * milliseconds, the precision Novi carries, so it is never rounded up. Text
 * that is no time is missing.
 */
function isoReading(text: Sql): Sql {
  const written = sql`TRANSLATE(${text}, 'T', ' ')`;
  const full = sql`LEFT(${written} || SUBSTR(${literal(REST_OF_READING)}, LENGTH(${written}) + 1), 23)`;
  return sql`TRY_TO_TIMESTAMP_NTZ(${full}, ${READING})`;
}

/**
 * `ROUND` to a constant number of places gives a `NUMBER` of that many
 * (docs.snowflake.com/en/sql-reference/functions/round), and what type a
 * choice among such has is not documented, so each keeps the places it had.
 */
const keeping =
  (kept: number): RoundedTo =>
  (exact, places) =>
    sql`CAST(ROUND(${exact}, ${raw(String(places))}) AS NUMBER(38, ${raw(String(kept))}))`;

/** A value as text, as Snowflake shows it unless its session says otherwise. */
function asText(value: Compiled): Sql {
  if (value.type === "string") return value.sql;
  if (value.type === "float") return fifteenDigitText(value.sql, "VARCHAR", keeping(18));
  if (value.time === "date") return sql`TO_CHAR(${value.sql}, ${DAY})`;
  if (value.time === "instant") return sql`TO_CHAR(${value.sql}, ${INSTANT_SHOWN})`;
  if (value.time !== undefined) return sql`TO_CHAR(${value.sql}, ${READING})`;
  return sql`CAST(${value.sql} AS VARCHAR)`;
}

/** The whitespace `to-number` allows around a number. */
const SPACE = " \t\r\n";

/**
 * A continuous percentile of a number, as a double: of `NUMBER`s, Snowflake
 * computes it as one, with places of its own choosing. The fraction is a
 * constant (Snowflake takes no other) checked to be a number from 0 to 1.
 */
function percentile(fraction: number): FunctionWriter {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new Error(`A percentile is a number from 0 to 1, not ${fraction}.`);
  }
  return (context) =>
    quantileOf(
      context,
      (value) => sql`PERCENTILE_CONT(${raw(String(fraction))}) WITHIN GROUP (ORDER BY ${value})`,
      double,
    );
}

/** `round`: an exact number's halves away from zero; a double as its 15 digits (`shown-doubles.ts`). */
const round: FunctionWriter = (context) => {
  const value = first(context);
  const places = roundDigits(context);
  const { type } = context.call;
  let rounded: Sql;
  if (value.type === "float") {
    const itself = roundSmallDigits(value.sql, places, keeping(37));
    rounded = roundFifteenDigits(value.sql, places, keeping(18), itself);
  } else if (value.type === "integer" && places >= 0) rounded = value.sql;
  else rounded = sql`ROUND(${value.sql}, ${raw(String(places))})`;
  if (type === "integer") rounded = whole(rounded);
  else if (type === "float" && value.type !== "float") rounded = double(rounded);
  return { sql: rounded, type };
};

/** A function of doubles, given its number as one: of a `DECFLOAT`, Snowflake gives a `DECFLOAT`. */
const ofDouble =
  (writer: FunctionWriter): FunctionWriter =>
  (context) =>
    writer({
      ...context,
      args: context.args.map((arg) =>
        arg.type === "float" && arg.literal === undefined ? arg : { ...arg, sql: double(arg.sql) },
      ),
    });

const functions: Record<string, FunctionWriter> = {
  // Snowflake promises no numerically stable computation of a variance, and
  // a stable one cannot be written in one aggregate, so neither is offered.
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...exactWriters({
    abs: STANDARD_FUNCTIONS.abs as FunctionWriter,
    min: STANDARD_FUNCTIONS.min as FunctionWriter,
    max: STANDARD_FUNCTIONS.max as FunctionWriter,
    sum: STANDARD_FUNCTIONS.sum as FunctionWriter,
    floor: STANDARD_FUNCTIONS.floor as FunctionWriter,
    ceil: STANDARD_FUNCTIONS.ceil as FunctionWriter,
    coalesce: STANDARD_FUNCTIONS.coalesce as FunctionWriter,
    case: STANDARD_FUNCTIONS.case as FunctionWriter,
    round,
    // `%` keeps every place of a NUMBER; what it gives of a DECFLOAT is not documented.
    bin: binWriter(
      undefined,
      undefined,
      (number) => (number.type === "integer" || number.type === "decimal") && !isDecfloat(number),
    ),
  }),
  lower: (context) => ({ sql: translate(first(context).sql, lowerTable()), type: "string" }),
  upper: (context) => ({ sql: translate(first(context).sql, upperTable()), type: "string" }),
  substring: (context) => {
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const { begin, count } = substringBounds(context, start, length);
    const taken =
      count === undefined ? sql`${text.sql}, ${begin}` : sql`${text.sql}, ${begin}, ${count}`;
    return { sql: sql`SUBSTR(${taken})`, type: "string" };
  },
  replace: (context) => {
    // What an empty piece gives is not documented; by the rules it is found nowhere.
    const [text, piece, by] = context.args as [Compiled, Compiled, Compiled];
    const replaced = sql`REPLACE(${text.sql}, ${piece.sql}, ${by.sql})`;
    const known = piece.literal?.value;
    if (typeof known === "string" && known !== "") return { sql: replaced, type: "string" };
    return {
      sql: sql`(CASE WHEN ${piece.sql} = '' AND ${by.sql} IS NOT NULL THEN ${text.sql} ELSE ${replaced} END)`,
      type: "string",
    };
  },
  concat: (context) => ({
    sql: sql`(${join(
      context.args.map((arg) => sql`COALESCE(${asText(arg)}, '')`),
      " || ",
    )})`,
    type: "string",
  }),
  "to-text": (context) => ({ sql: asText(first(context)), type: "string" }),
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") return { sql: double(value.sql), type: "float" };
    // Text past a double's range may read as an infinity, which is missing where it is used.
    return {
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN TRY_TO_DOUBLE(TRIM(${value.sql}, ${literal(SPACE)})) END)`,
      type: "float",
      nonFinite: true,
    };
  },
  power: ofDouble(powerWriter("LN")),
  sqrt: ofDouble(STANDARD_FUNCTIONS.sqrt as FunctionWriter),
  exp: ofDouble(STANDARD_FUNCTIONS.exp as FunctionWriter),
  log: ofDouble((context) => {
    const value = first(context).sql;
    return { sql: sql`LOG(10, CASE WHEN ${value} > 0 THEN ${value} END)`, type: "float" };
  }),
  // AVG of NUMBERs gives a NUMBER, with places of Snowflake's choosing.
  avg: (context: CallContext) => ({
    sql: sql`AVG(${double(first(context).sql)})`,
    type: "float",
  }),
  median: percentile(0.5),
  percentile: (context) => percentile(Number(context.call.options.p))(context),
  "approx-distinct": (context) => ({
    sql: sql`APPROX_COUNT_DISTINCT(${first(context).sql})`,
    type: "integer",
  }),
};

/** The types that hold text, as the driver names them. */
const TEXT = /^VARCHAR\b/i;
/** Types offered as text that are not text: a UUID, an interval, an address. */
const NOT_TEXT = /^(?:UUID|INTERVAL|IPADDRESS)\b/i;

/**
 * Text without the collation its column may have. An empty collation is
 * none, and text without one is compared by its UTF-8 bytes
 * (docs.snowflake.com/en/sql-reference/collation, "Collation precedence in
 * multi-string operations"), as long as nothing it is compared with has one.
 */
const uncollated = (text: Sql): Sql => sql`COLLATE(${text}, '')`;

/**
 * A stored column read as text. A column made with a collation compares,
 * groups, sorts, and matches by it, which may set aside case, accents,
 * punctuation, or blanks, and `INFORMATION_SCHEMA` does not say which have
 * one ("Not applicable for Snowflake", its COLUMNS view). So every column is
 * read without: a row policy for one value lets no other through, wherever
 * the column is read.
 */
const readText = (column: Sql, databaseType = ""): Sql =>
  uncollated(TEXT.test(databaseType) ? column : sql`CAST(${column} AS VARCHAR)`);

/** A column whose type is offered as text and is not, cast to it. */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (!NOT_TEXT.test(databaseType)) return undefined;
  const uuid = /^UUID\b/i.test(databaseType);
  return { sql: sql`CAST(${column} AS VARCHAR)`, column, key: uuid ? "UUID" : undefined };
}

/** A stored column as it is read, where not as it is (`Dialect.storedRead`). */
function storedRead(
  column: Sql,
  stored: { baseType: BaseType; databaseType: string | undefined },
): StoredRead | undefined {
  if (stored.baseType === "string") return { sql: readText(column, stored.databaseType), column };
  if (stored.baseType !== "float") return undefined;
  return finiteRead(column, NEGATIVE_INFINITY, INFINITY, (constant) => {
    // Read from its digits, as the column's own values are, never from a NUMBER.
    const value = constant.literal?.value;
    return typeof value === "number"
      ? sql`TO_DOUBLE(${param(String(value), "text")})`
      : constant.sql;
  });
}

const PARTS: Record<Exclude<ClockPart, "dow">, string> = {
  year: "'year'",
  quarter: "'quarter'",
  month: "'month'",
  day: "'day'",
  hour: "'hour'",
  minute: "'minute'",
  second: "'second'",
  doy: "'dayofyear'",
};

/** The ISO day of the week, 1 for Monday to 7 for Sunday: the one no session parameter moves. */
const isoDay = (local: Sql): Sql => sql`DATE_PART('dayofweekiso', ${local})`;

const ADD_UNITS = { day: "'day'", month: "'month'" } as const;

/** The most significant digits every double holds: a number of no more reads back from it as written. */
const DOUBLE_DIGITS = 15;

/** A decimal's text bound as a `NUMBER` of its own digits. */
function numberOf(placeholder: string, digits: { precision: number; scale: number }): string {
  return `CAST(${placeholder} AS NUMBER(${digits.precision}, ${digits.scale}))`;
}

/** The digits of a decimal's text (`-12.50` has 4, 2 of them after the point); null where it is not written so. */
function writtenDigits(text: string): { precision: number; scale: number } | null {
  const match = /^[-+]?([0-9]+)(?:[.]([0-9]+))?$/.exec(text.trim());
  if (match === null) return null;
  const scale = (match[2] ?? "").length;
  const before = (match[1] as string).replace(/^0+/, "").length;
  return { precision: Math.max(1, before + scale), scale };
}

/** What the driver keeps of Snowflake's refusal: its code, and its SQLSTATE. */
function failureOf(error: unknown): { code: string; state: string; message: string } {
  return {
    code: String(errorField(error, "code") ?? ""),
    state: String(errorField(error, "sqlState") ?? ""),
    message: String(errorField(error, "message") ?? ""),
  };
}

export const snowflake: Dialect = {
  id: "snowflake",
  displayName: "Snowflake",
  // No number of values is documented; the statement's own size bounds them.
  maxParams: 50_000,
  // Past this Snowflake runs a statement but keeps only part of its text
  // (docs.snowflake.com/en/user-guide/query-size-limits).
  maxStatementBytes: 1_000_000,
  orderByOutputs: "alias",
  orderByInputs: "select",
  freeOrder: null,
  // 200,000 are allowed; a longer list is split into several joined by OR, which means the same.
  maxInList: 10_000,
  fence: null,
  // Its planner may merge a subquery into the query around it, and documents no way to stop it.
  mergesSubqueries: true,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text is ordered and compared by its UTF-8 bytes, every column being read
  // without a collation (`readText`), and case is mapped by the shared tables.
  departures: new Set(),
  functions,
  quoteIdentifier: quoteWith('"'),
  bind(_index, value, type) {
    const placeholder = "?";
    switch (type) {
      case "text":
      case "zone":
        return { text: `CAST(${placeholder} AS VARCHAR)`, value };
      case "integer":
        return { text: `CAST(${placeholder} AS ${WHOLE})`, value };
      case "number": {
        // As a NUMBER where the number's shortest digits are few enough that a
        // double column compared with it reads it as the same double, so a
        // NUMBER column is compared as stored; as a double otherwise.
        const digits = typeof value === "number" ? writtenDigits(String(value)) : null;
        return digits === null || digits.precision > DOUBLE_DIGITS
          ? { text: `CAST(${placeholder} AS FLOAT)`, value }
          : { text: numberOf(placeholder, digits), value: String(value) };
      }
      case "exact": {
        const digits = writtenDigits(String(value));
        if (digits === null || !holdsDigits(digits)) {
          throw numberOutOfRange(
            "Snowflake",
            String(value),
            "at most 38 digits, 37 of them after the point",
          );
        }
        return { text: numberOf(placeholder, digits), value };
      }
      case "boolean":
        return { text: `CAST(${placeholder} AS BOOLEAN)`, value };
      case "date":
        return { text: `TO_DATE(${placeholder}, 'YYYY-MM-DD')`, value };
      case "local":
        return {
          text: `TO_TIMESTAMP_NTZ(${placeholder}, 'YYYY-MM-DD HH24:MI:SS.FF3')`,
          value: spaced(String(value)),
        };
      case "instant":
        return {
          text: `TO_TIMESTAMP_LTZ(${placeholder}, 'YYYY-MM-DD HH24:MI:SS.FF3 TZH:TZM')`,
          value: `${spaced(formatLocal(value as number, "UTC"))} +00:00`,
        };
      case "list":
        return noList("Snowflake");
    }
  },
  time: {
    read(column, storage, context) {
      switch (storage) {
        case "instant":
          return { sql: fromUtcReading(column), time: "instant" };
        case "local":
          return { sql: column, time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text": {
          // Regular expressions refuse a column with a collation.
          const text = uncollated(column);
          const local = matches(text, ISO_LOCAL);
          const zoned = matches(text, ISO_ZONED);
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN TRY_TO_DATE(LEFT(${text}, 10), ${DAY}) END)`,
              time: "date",
            };
          }
          const written = sql`REGEXP_REPLACE(${text}, '(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$', '')`;
          const instant = fromUtcReading(
            sql`DATEADD('minute', - ${isoOffsetMinutes(text)}, ${isoReading(written)})`,
          );
          const reading = fromLocal(isoReading(text), context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          return {
            sql: fromMicroseconds(sql`ROUND(${countWithin(column, 1, COUNTS)} * 1000000)`),
            time: "instant",
          };
        case "epoch-ms":
          return {
            sql: fromMicroseconds(sql`ROUND(${countWithin(column, 1000, COUNTS)} * 1000)`),
            time: "instant",
          };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    // Every date and timestamp of those years is one, and so is every count read as one.
    readableWithinCalendar: true,
    // A timestamp holds nanoseconds unless its type says fewer digits (`TIMESTAMP_NTZ(3)`).
    finerThanMilliseconds: (type) => !/\([0-3]\)$/.test(type.trim()),
    storedInstant: null,
    // Not run on an account: a place stops at a time and counts the rows at it.
    exactTime: null,
    zoneRange: null,
    // A TIMESTAMP_NTZ holding UTC readings is compared with readings, not converted.
    instantAs: (type) => (/^(?:TIMESTAMP_NTZ|DATETIME)\b/i.test(type) ? "local" : "instant"),
    toLocal: (instant, zone) =>
      zone === "UTC" ? utcReading(instant) : zoneReading(utcReading(instant), zone),
    fromLocal,
    shownLocal: shownReading,
    dateToLocal: (date) => sql`CAST(${date} AS TIMESTAMP_NTZ)`,
    localToDate: (local) => sql`CAST(${local} AS DATE)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return dateTrunc(unit, local);
      const back = sql`((${isoDay(local)} + 7 - ${weekStart}) % 7)`;
      return sql`DATEADD('day', - ${back}, DATE_TRUNC('day', ${local}))`;
    },
    part: (local, part) =>
      part === "dow" ? sql`(${isoDay(local)} % 7)` : sql`DATE_PART(${word(PARTS, part)}, ${local})`,
    addLocal: (local, amount, unit) =>
      sql`DATEADD(${word(ADD_UNITS, unit)}, ${whole(amount)}, ${local})`,
    addMinutes: (instant, minutes) => sql`DATEADD('minute', ${whole(minutes)}, ${instant})`,
    epochMilliseconds: (value) => since1970("'millisecond'", value),
    // A NUMBER divided by one keeps six more places: every microsecond.
    epochSeconds: (value) => sql`(${since1970("'microsecond'", value)} / 1000000)`,
    now: () => raw("CURRENT_TIMESTAMP()"),
    output: (value) => value,
  },
  aggregateConflict: null,
  orderKey: nullsLast,
  divide: (a, b) => divideDoubles(a, b, (value) => snowflake.finite(value)),
  quotient: doubleQuotient,
  // `/` of NUMBERs is a fraction, rounded; less its remainder, the dividend divides evenly.
  intDivide: (a, b) => whole(sql`(${a} - (${a} % ${b})) / ${b}`),
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: whole,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(snowflake, fold, text, needle, where, caseSensitive),
  storedText,
  storedRead,
  // Not a number is above every number, infinity included.
  finite: (value) =>
    sql`(CASE WHEN ${value} > ${NEGATIVE_INFINITY} AND ${value} < ${INFINITY} THEN ${value} END)`,
  // What arithmetic on doubles gives past their range is not documented. A
  // conversion past it gives an infinity; a statement that fails instead
  // fails with a message, where treating an infinity as impossible could show
  // a wrong answer.
  overflow: "infinity",
  // `IS TRUE` is not in Snowflake's reference.
  definite: (condition, negate) =>
    negate ? sql`(NOT COALESCE(${condition}, FALSE))` : sql`COALESCE(${condition}, FALSE)`,
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(snowflake, value),
  limit: limitClause,
  offset: offsetClause,
  // The SQL API writes a value of these as exact text, and grouping keeps them apart: text is
  // read without its collation. A timestamp is cut to its millisecond, so it makes no key there.
  keyTypes: [
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "NUMBER\\(\\d+,\\s*0\\)",
      group: "whole",
    },
    {
      baseType: "decimal",
      pattern: "NUMBER\\(\\d+,\\s*\\d+\\)",
      group: "same",
      identical: true,
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: true,
      pattern: "VARCHAR(?:\\(\\d+\\))?",
      group: "text",
      text: true,
    },
    { baseType: "string", keepsKeyOnTransfer: true, pattern: "UUID", group: "uuid" },
    { baseType: "boolean", keepsKeyOnTransfer: true, pattern: "BOOLEAN", group: "flag" },
    { baseType: "date", keepsKeyOnTransfer: true, pattern: "DATE", group: "day" },
    { baseType: "datetime", pattern: "TIMESTAMP_NTZ(?:\\(\\d\\))?", group: "local" },
    { baseType: "datetime", pattern: "TIMESTAMP_(?:LTZ|TZ)(?:\\(\\d\\))?", group: "instant" },
  ],
  // Of the types above only VARCHAR is text, and either column may have a collation.
  keyText: (left, right) => sql`${uncollated(left)} = ${uncollated(right)}`,
  textOrderTotal: true,
  textBytes: { order: uncollated },
  mapError(error) {
    if (error instanceof NoviError) return error;
    const { code, state, message } = failureOf(error);
    const details = code === "" ? undefined : { databaseCode: code };
    if (state === "57014") {
      // Cancelled by someone, or by the time limit the statement was sent with.
      return engineError(
        /timeout/i.test(message) ? "query-timeout" : "query-cancelled",
        error,
        details,
      );
    }
    if (state === "22003") return numberOverflow(error, details);
    if (state === "57P03" || state.startsWith("08")) {
      return engineError("datasource-unavailable", error, details);
    }
    return engineError("query-failed", error, details);
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: true,
    identifierCase: "upper",
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    executableComments: false,
    // `:` reads a value inside a VARIANT (`payload:city`), so it names no placeholder here.
    placeholders: { question: true, dollarNumber: false, named: [] },
  },
  defaultTemporalStorage: "local",
  nativeColumns: namedColumns,
  nativeTimes: [
    { pattern: /^TIMESTAMP_(?:LTZ|TZ)\b/i, time: "instant" },
    { pattern: /^(?:TIMESTAMP_NTZ|DATETIME)\b/i, time: "source-local" },
  ],
  session: { settings: SETTINGS },
};
