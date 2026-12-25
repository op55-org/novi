import { NoviError, readableCalendar } from "@novi/core";
import {
  binWriter,
  quantileOf,
  roundDigits,
  roundLarge,
  STANDARD_FUNCTIONS,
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
  TextMatch,
} from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import { type CharTable, foldTable, lowerTable, upperTable } from "./case.ts";
import {
  divisionOperands,
  engineError,
  errorField,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  namedColumns,
  noList,
  nullsLast,
  numberOverflow,
  offsetClause,
  quoteWith,
  quotientOf,
  spaced,
} from "./common.ts";
import {
  chosenExactly,
  comparedExactly,
  digitsOf,
  exactArithmetic,
  exactSum,
  exactType,
  floored,
  lessRemainder,
  orPast,
  wideWhole,
} from "./databricks-exact.ts";
import { exactResults } from "./exact.ts";

/**
 * Databricks SQL: a SQL warehouse, over the tables of Unity Catalog,
 * whose schemas are named by their catalog and themselves (`main.sales`,
 * `NativeSyntax.catalogs`). Written from Databricks' SQL language
 * reference (docs.databricks.com, "SQL language reference"); none of it has
 * been run on a warehouse, which only the tests given one do
 * (`NOVI_TEST_DATABRICKS_URL`).
 *
 * The service takes no settings with a statement, and an administrator may
 * have changed two that would change what one means: `TIMEZONE`, and
 * `ANSI_MODE`, which is off in older accounts. So the SQL asks for neither:
 *
 * - Nothing converts between a `TIMESTAMP` and a wall-clock time, or takes
 *   a part of a `TIMESTAMP`, since both read the session's zone; a
 *   `TIMESTAMP` is only compared, and counted in microseconds since 1970.
 * - Whole numbers are computed as decimals (`databricks-exact.ts`), which
 *   never wrap, text is cast with `TRY_CAST`, and a division by zero is
 *   made missing first. A number past 38 digits, which `ANSI_MODE` makes an
 *   error and its absence missing, is an error either way (`orPast`).
 *
 * | Kind | Databricks value |
 * | --- | --- |
 * | `instant` | A `TIMESTAMP`. |
 * | `source-local`, `report-local` | A `TIMESTAMP_NTZ` whose reading is the wall-clock time, on which no operation reads a zone ("TIMESTAMP_NTZ type"). |
 * | `date` | A `DATE`. |
 *
 * Text compares by its bytes, the default collation (`UTF8_BINARY`); a
 * column of another is read under that one (`storedText`). Case is mapped
 * by Novi's own tables, since the reference does not say which `UPPER` and
 * `LOWER` follow. Variance and standard deviation are not offered: the
 * reference does not promise a numerically stable computation.
 */

const INFINITY = raw("CAST('Infinity' AS DOUBLE)");
const NEGATIVE_INFINITY = raw("CAST('-Infinity' AS DOUBLE)");

/**
 * A constant of Novi's own as SQL text. A backslash in a string escapes,
 * and a doubled quote is not a quote but two strings joined ("STRING
 * type"), so a constant holding either would not read as written; none
 * does, and one that did is a programming error.
 */
function literal(text: string): Sql {
  if (/['\\]/.test(text))
    throw new Error("A Databricks constant must not hold a quote or a backslash.");
  return raw(`'${text}'`);
}

/**
 * Whether text matches one of Novi's patterns whole. A pattern's `$` would
 * also match before a line break that ends the text, so it is written `\z`,
 * in a raw string, where a backslash is itself.
 */
function matches(text: Sql, pattern: string): Sql {
  if (!pattern.endsWith("$") || /['\\]/.test(pattern)) {
    throw new Error("A pattern must end at the text's end and hold no quote or backslash.");
  }
  return sql`(${text} RLIKE ${raw(`r'${pattern.slice(0, -1)}\\z'`)})`;
}

/** A number as text that reads back as the same `DOUBLE`. */
const double = (value: number): Sql => raw(`${value}D`);

const asDouble = (value: Sql): Sql => sql`CAST(${value} AS DOUBLE)`;

/** A value as a double: itself where it is one in the statement. */
const doubled = (value: Compiled): Sql =>
  value.type === "float" && value.literal === undefined ? value.sql : asDouble(value.sql);

const DAY_MS = 86_400_000;
const EPOCH = raw("TIMESTAMP_NTZ'1970-01-01 00:00:00'");
const zone = (name: string): Sql => param(name, "zone");

/** Seconds, a decimal to the microsecond, as an interval. */
const seconds = (count: Sql): Sql =>
  sql`MAKE_DT_INTERVAL(0, 0, 0, CAST(${count} AS DECIMAL(18, 6)))`;

/** The seconds since 1970 of a wall-clock time read as if on UTC, exactly, to the microsecond. */
const localSeconds = (local: Sql): Sql => sql`CAST((${local} - ${EPOCH}) AS DECIMAL(20, 6))`;

/** The seconds since 1970 of an instant, exactly, to the microsecond. */
const instantSeconds = (instant: Sql): Sql =>
  sql`(CAST(UNIX_MICROS(${instant}) AS DECIMAL(20, 0)) * CAST(0.000001 AS DECIMAL(6, 6)))`;

/** An instant as the reading of UTC's clock, without the session's zone. */
const utcReading = (instant: Sql): Sql => sql`(${EPOCH} + ${seconds(instantSeconds(instant))})`;

/** The instant a reading of UTC's clock names, without the session's zone. */
const fromUtc = (reading: Sql): Sql =>
  sql`TIMESTAMP_MICROS(CAST(${localSeconds(reading)} * 1000000 AS BIGINT))`;

/** A reading of UTC's clock as the reading of `at`'s, `at` a bound zone. */
const converted = (reading: Sql, at: Sql): Sql => sql`CONVERT_TIMEZONE('UTC', ${at}, ${reading})`;

const toLocal = (instant: Sql, name: string): Sql =>
  name === "UTC" ? utcReading(instant) : converted(utcReading(instant), zone(name));

/** `local` read with the offset a day before (`first`) and a day after (`second`), as readings of UTC's clock. */
function readWithOffsets(local: Sql, at: Sql): { first: Sql; second: Sql } {
  const back = (shift: string) => {
    const moved = sql`(${local} ${raw(shift)} MAKE_DT_INTERVAL(1))`;
    return sql`(${local} - (${converted(moved, at)} - ${moved}))`;
  };
  return { first: back("-"), second: back("+") };
}

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`. The reference does not say what
 * `CONVERT_TIMEZONE` from a zone gives for a reading a clock change skips
 * or shows twice, so the instant is found with conversions from UTC alone:
 * the reading read with the offset a day before and a day after. Away from
 * a change they agree. When clocks go back, the first is the first of two
 * instants while it still shows the reading; when they go forward, a
 * skipped reading shows on neither, and the first has the offset before
 * the change.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return fromUtc(local);
  const at = zone(name);
  const { first, second } = readWithOffsets(local, at);
  return fromUtc(
    sql`(CASE WHEN ${converted(first, at)} <> ${local} AND ${converted(second, at)} = ${local} THEN ${second} ELSE ${first} END)`,
  );
}

/**
 * `TimeDialect.shownLocal`: a reading the second instant shows is one the
 * zone shows; any other is shown by the first, past the change for one the
 * clock skips.
 */
function shownLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const at = zone(name);
  const { first, second } = readWithOffsets(local, at);
  return sql`(CASE WHEN ${converted(second, at)} = ${local} THEN ${local} ELSE ${converted(first, at)} END)`;
}

const day = (local: Sql): Sql => sql`CAST(${local} AS DATE)`;
const midnight = (date: Sql): Sql => sql`CAST(${date} AS TIMESTAMP_NTZ)`;

const MONTHS = { month: "'MM'", quarter: "'QUARTER'", year: "'YEAR'" } as const;
const SPANS = { minute: "60", hour: "3600" } as const;

/** Parts of a day, read from the date, which has no zone; those of a time, from the reading. */
const PARTS: Record<ClockPart, (local: Sql) => Sql> = {
  year: (local) => sql`EXTRACT(YEAR FROM ${day(local)})`,
  quarter: (local) => sql`EXTRACT(QUARTER FROM ${day(local)})`,
  month: (local) => sql`EXTRACT(MONTH FROM ${day(local)})`,
  day: (local) => sql`EXTRACT(DAY FROM ${day(local)})`,
  // Databricks counts Sunday as 1.
  dow: (local) => sql`(EXTRACT(DAYOFWEEK FROM ${day(local)}) - 1)`,
  doy: (local) => sql`EXTRACT(DOY FROM ${day(local)})`,
  hour: (local) => sql`EXTRACT(HOUR FROM ${local})`,
  minute: (local) => sql`EXTRACT(MINUTE FROM ${local})`,
  second: (local) => sql`CAST(FLOOR(EXTRACT(SECOND FROM ${local})) AS INT)`,
};

/** The offset that ends ISO text, in minutes east of UTC; `Z` is 0. */
function isoOffsetMinutes(text: Sql): Sql {
  const offset = sql`COALESCE(REGEXP_SUBSTR(${text}, '[+-][0-9]{2}(:?[0-9]{2})?$'), '+00')`;
  const digits = sql`REPLACE(SUBSTR(${offset}, 2), ':', '')`;
  const minutes = sql`(TRY_CAST(SUBSTR(${digits}, 1, 2) AS INT) * 60 + (CASE WHEN LENGTH(${digits}) = 4 THEN TRY_CAST(SUBSTR(${digits}, 3, 2) AS INT) ELSE 0 END))`;
  return sql`(CASE WHEN STARTSWITH(${offset}, '-') THEN - ${minutes} ELSE ${minutes} END)`;
}

/** ISO text without an offset as a reading, its fraction cut to milliseconds, the precision Novi carries. */
const isoReading = (text: Sql): Sql => sql`TRY_CAST(SUBSTR(${text}, 1, 23) AS TIMESTAMP_NTZ)`;

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

/** Characters replaced one by one by a table of Novi's, which holds no quote or backslash. */
const translate = (text: Sql, table: CharTable): Sql =>
  sql`TRANSLATE(${text}, ${literal(table.from)}, ${literal(table.to)})`;

/**
 * Whether `text` holds `needle` where asked, through functions that take no
 * pattern, so `%` and `_` are themselves; ignoring case, both sides are
 * folded first by Unicode's simple case folding.
 */
function textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
  const side = (value: Sql): Sql => (caseSensitive ? value : translate(value, foldTable()));
  const functions = { contains: "CONTAINS", starts: "STARTSWITH", ends: "ENDSWITH" } as const;
  return sql`${word(functions, where)}(${side(text)}, ${side(needle.sql)})`;
}

/** A value as text, as Databricks writes it; an instant as its reading on UTC, whatever the session's zone. */
function asText(value: Compiled): Sql {
  if (value.type === "string") return value.sql;
  return sql`CAST(${value.time === "instant" ? utcReading(value.sql) : value.sql} AS STRING)`;
}

/** A double below 2^52 may have a fraction; from there on every one is a whole number. */
const FRACTIONS_END = 2 ** 52;

/** `FLOOR` or `CEIL` of a double as a double: Databricks gives a `BIGINT`, which a large one does not fit. */
const wholeDouble = (name: "FLOOR" | "CEIL", value: Sql): Sql =>
  sql`(CASE WHEN ABS(${value}) < ${double(FRACTIONS_END)} THEN ${asDouble(sql`${raw(name)}(${value})`)} ELSE ${value} END)`;

/** `floor` or `ceil`: a whole number is its own, and a decimal's result a decimal without places. */
const whole =
  (name: "FLOOR" | "CEIL"): FunctionWriter =>
  (context) => {
    const value = first(context);
    if (value.type === "float") {
      return {
        sql: wholeDouble(name, value.sql),
        type: context.call.type,
        databaseType: "DOUBLE",
      };
    }
    if (value.type === "integer") {
      const { sql: same, databaseType, digits } = value;
      return { sql: same, type: context.call.type, databaseType, digits };
    }
    return {
      sql: sql`${raw(name)}(${value.sql})`,
      type: context.call.type,
      databaseType: "DECIMAL(38,0)",
    };
  };

/**
 * `round` of a double, as its shortest text shows it: that text read as a
 * decimal, which holds every digit of it (from 0.1, a double's 17 digits
 * end within 18 places; below, a number that rounds to more than zero ends
 * within 28), and rounded, halves away from zero ("round function").
 */
function roundDouble(context: CallContext): Compiled {
  const value = first(context).sql;
  const places = roundDigits(context);
  const digits = raw(String(places));
  const text = sql`CAST(${value} AS STRING)`;
  const through = (scale: number): Sql =>
    asDouble(sql`ROUND(TRY_CAST(${text} AS DECIMAL(38, ${raw(String(scale))})), ${digits})`);
  const large = roundLarge(value, places, through(0));
  return {
    sql: sql`(CASE WHEN ABS(${value}) < ${raw(`5e${-places - 1}D`)} THEN ${double(0)} WHEN ABS(${value}) < ${double(0.1)} THEN ${through(37)} WHEN ABS(${value}) < ${raw("1e19D")} THEN ${through(18)} ELSE ${large} END)`,
    type: context.call.type,
  };
}

/** The most places a decimal has beside which the engine compares a bin's edge, a `BIGINT`, exactly. */
const EDGE_PLACES = 18;

/**
 * Bins (`binWriter`): of whole numbers and decimals from the whole number
 * not above each (`floored`), in decimals without places, which lose no
 * digit; and of doubles, and in bins of a width that is not whole, in
 * doubles.
 */
const bin: FunctionWriter = (context) => {
  const number = first(context);
  const { binning } = context.call;
  const exactly =
    number.type !== "float" &&
    Number.isSafeInteger(binning?.width) &&
    Number.isSafeInteger(binning?.origin);
  if (!exactly) {
    const args = [{ ...number, sql: doubled(number) }, ...context.args.slice(1)];
    const written = binWriter(undefined, undefined, () => false)({ ...context, args });
    return { ...written, databaseType: "DOUBLE" };
  }
  const own = floored(number);
  const less = (remainder: Sql) => lessRemainder(own, remainder, sql`${number.sql} IS NOT NULL`);
  const written = binWriter(
    (_, remainder) => less(remainder).sql,
    () => own.sql,
  )(context);
  // The same whatever the remainder is.
  const { digits } = less(raw("0"));
  // A filter on the bin compares the number with its edges: a whole edge is not above a number
  // where it is not above the number's own whole part.
  const places = digitsOf(number);
  const beside =
    number.type === "integer" ||
    (places !== null && places.scale <= EDGE_PLACES && places.precision < 38);
  const of = beside ? number : { sql: own.sql, type: number.type, digits: own.digits };
  return {
    ...written,
    ...(written.binned === undefined ? {} : { binned: { ...written.binned, of } }),
    digits,
    databaseType: `DECIMAL(${digits.precision},0)`,
  };
};

/**
 * A writer whose whole numbers say what holds them: a function's own (a
 * count, a length, a part of a time) at most 64 bits, and the least and
 * greatest what they were chosen from.
 */
const wholeTagged =
  (name: string, writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    if (
      written.type !== "integer" ||
      written.databaseType !== undefined ||
      written.digits !== undefined
    ) {
      return written;
    }
    if (name !== "min" && name !== "max") return { ...written, databaseType: "BIGINT" };
    const { databaseType, digits } = first(context);
    return { ...written, databaseType, digits };
  };

const standard = (name: string): FunctionWriter => STANDARD_FUNCTIONS[name] as FunctionWriter;

const writers: Record<string, FunctionWriter> = {
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...Object.fromEntries(
    (["=", "!=", "<", "<=", ">", ">=", "in"] as const).map((name) => [
      name,
      comparedExactly(name, standard(name)),
    ]),
  ),
  ...exactArithmetic(doubled),
  floor: whole("FLOOR"),
  ceil: whole("CEIL"),
  bin,
  sum: (context) =>
    first(context).type === "float" ? standard("sum")(context) : exactSum(context),
  avg: (context) => ({ sql: sql`AVG(${doubled(first(context))})`, type: "float" }),
  lower: (context) => ({ sql: translate(first(context).sql, lowerTable()), type: "string" }),
  upper: (context) => ({ sql: translate(first(context).sql, upperTable()), type: "string" }),
  concat: (context) => ({
    // CONCAT is missing when any part is.
    sql: sql`CONCAT(${join(
      context.args.map((arg) => sql`COALESCE(${asText(arg)}, '')`),
      ", ",
    )})`,
    type: "string",
  }),
  "to-text": (context) => ({ sql: asText(first(context)), type: "string" }),
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") return { sql: doubled(value), type: "float" };
    return {
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN TRY_CAST(TRIM(BOTH ${literal(" \t\r\n")} FROM ${value.sql}) AS DOUBLE) END)`,
      type: "float",
      // Text past a double's range may read as an infinity.
      nonFinite: true,
    };
  },
  round: (context) => {
    const value = first(context);
    if (value.type === "float") return roundDouble(context);
    const places = roundDigits(context);
    const number = value.type === "integer" ? wideWhole(value) : value.sql;
    const rounded = sql`ROUND(${number}, ${raw(String(places))})`;
    // Rounding up to tens may take a number of 38 digits to one of 39.
    const own = digitsOf(value);
    const past = places < 0 && (own === null || own.precision - own.scale === 38);
    return {
      sql: past ? orPast(rounded, sql`${number} IS NOT NULL`) : rounded,
      type: context.call.type,
      ...(value.type === "integer" ? { databaseType: "DECIMAL(38,0)" } : {}),
    };
  },
  power: (context) => {
    const [base, exponent] = (context.args as [Compiled, Compiled]).map(doubled) as [Sql, Sql];
    // Out of its domain it is missing, as on the other engines. RINT gives a double, where FLOOR
    // gives a BIGINT a large exponent does not fit.
    return {
      sql: sql`POWER((CASE WHEN (${base} < 0 AND ${exponent} <> RINT(${exponent})) OR (${base} = 0 AND ${exponent} < 0) THEN NULL ELSE ${base} END), ${exponent})`,
      type: "float",
    };
  },
  median: (context) => percentile(0.5)(context),
  percentile: (context) => percentile(Number(context.call.options.p))(context),
  "approx-distinct": (context) => ({
    sql: sql`APPROX_COUNT_DISTINCT(${first(context).sql})`,
    type: "integer",
  }),
};

/** What gives an exact number says its digits, so arithmetic on it is as exact as on a column. */
const functions: Record<string, FunctionWriter> = Object.fromEntries(
  Object.entries({
    ...writers,
    ...exactResults(
      {
        abs: writers.abs as FunctionWriter,
        min: standard("min"),
        max: standard("max"),
        round: writers.round as FunctionWriter,
        floor: writers.floor as FunctionWriter,
        ceil: writers.ceil as FunctionWriter,
        coalesce: chosenExactly(standard("coalesce"), () => true),
        // A case's values follow its conditions, and the last stands alone when there is one.
        case: chosenExactly(
          standard("case"),
          (index, count) => index % 2 === 1 || (count % 2 === 1 && index === count - 1),
        ),
      },
      digitsOf,
    ),
  }).map(([name, writer]) => [name, wholeTagged(name, writer)]),
);

/**
 * A continuous percentile of numbers, as a double. The fraction is written
 * as a literal (`PERCENTILE_CONT` takes no other), checked to be a number
 * from 0 to 1.
 */
function percentile(fraction: number): FunctionWriter {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new Error(`A percentile is a number from 0 to 1, not ${fraction}.`);
  }
  return (context) =>
    quantileOf(
      context,
      (value) => sql`PERCENTILE_CONT(${raw(String(fraction))}) WITHIN GROUP (ORDER BY ${value})`,
      asDouble,
    );
}

/** Text under the collation that compares its bytes. */
const byBytes = (text: Sql): Sql => sql`(${text} COLLATE UTF8_BINARY)`;

/**
 * A text column of a collation of its own (`STRING COLLATE UNICODE_CI`),
 * read under the one every other text has. Text equal by its bytes is equal
 * under any collation, so a filter for one value compares the stored column
 * too, by which the engine can skip files.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  const collation = /\bCOLLATE\s+(\S+)\s*$/i.exec(databaseType)?.[1];
  if (collation === undefined || collation.toUpperCase() === "UTF8_BINARY") return undefined;
  return {
    sql: byBytes(column),
    column,
    equals: (text) => sql`((${column} = ${text}) AND (${byBytes(column)} = ${text}))`,
  };
}

/** A `FLOAT` or `DOUBLE` column, whose infinities and `NaN` (above every number) read as missing. */
function storedDouble(column: Sql, databaseType: string | undefined): StoredRead {
  const read = finiteRead(column, NEGATIVE_INFINITY, INFINITY);
  // Two FLOATs are computed as FLOATs: read as the doubles that are exactly their values.
  return databaseType?.toUpperCase() === "FLOAT" ? { ...read, sql: asDouble(column) } : read;
}

/**
 * Whether a stored time is one a result shows (`Dialect.keyPresent`). A
 * `DATE` and a `TIMESTAMP` reach past both ends of a result's calendar
 * ("DATE type" and "TIMESTAMP type", "Limits"). Each bound is a constant of
 * the column's own type, an instant's counted from 1970, so the session's
 * zone is not read. The last visible millisecond counts whole: the end is
 * the one after it.
 */
const withinCalendar: NonNullable<Dialect["keyPresent"]> = (value, field, settings) => {
  const { baseType, temporalStorage: storage } = field;
  if (baseType !== "date" && baseType !== "datetime") return undefined;
  // A count or a text is there where it is read as a time (`storedPresence`).
  if (storage === "epoch-seconds" || storage === "epoch-ms" || storage === "iso-text") {
    return undefined;
  }
  const at = (ms: number) => new Date(ms).toISOString();
  if (baseType === "date") {
    const [first, last] = readableCalendar(settings.reportTimeZone);
    const from = Math.ceil(first / DAY_MS) * DAY_MS;
    const [start, end] = [from, last].map((ms) => param(at(ms).replace(/T.*$/, ""), "date"));
    return sql`(${value} >= ${start as Sql} AND ${value} <= ${end as Sql})`;
  }
  if (storage === "local" || (!storage && /_NTZ\b/i.test(field.databaseType ?? ""))) {
    const [first, last] = readableCalendar(settings.sourceTimeZone);
    // Every zone's last is a whole second.
    const [start, end] = [at(first), at(last).replace(".000Z", ".001Z")].map((text) =>
      param(text.replace(/Z$/, ""), "local"),
    );
    return sql`(${value} >= ${start as Sql} AND ${value} < ${end as Sql})`;
  }
  const [first, last] = readableCalendar("UTC");
  const instant = (ms: number) => raw(`TIMESTAMP_MICROS(${BigInt(ms) * 1000n})`);
  return sql`(${value} >= ${instant(first)} AND ${value} < ${instant(last + 1)})`;
};

/** Databricks' error classes for a number past what its type holds. */
const PAST_RANGE =
  /\b(?:ARITHMETIC_OVERFLOW|NUMERIC_VALUE_OUT_OF_RANGE|CAST_OVERFLOW|INTERVAL_ARITHMETIC_OVERFLOW|BINARY_ARITHMETIC_OVERFLOW|DECIMAL_PRECISION_EXCEEDS_MAX_PRECISION)\b/;

export const databricks: Dialect = {
  id: "databricks",
  displayName: "Databricks",
  // The service states no limit; values travel in the request's JSON body beside a statement of
  // at most 16 MiB, which `MAX_STATEMENT_SIZE` keeps below.
  maxParams: 10_000,
  maxStatementBytes: null,
  maxInList: 10_000,
  aggregateConflict: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  freeOrder: null,
  // Its optimizer merges projections, and nothing is documented to stop it.
  fence: null,
  mergesSubqueries: true,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // A column written by hand may have a collation its result's type does not name.
  departures: new Set(["text-order", "text-equality"]),
  functions,
  quoteIdentifier: quoteWith("`"),
  namesParams: true,
  bind(index, value, type) {
    // The driver declares each parameter's type from its kind (`kinds`).
    const text = `:p${index}`;
    switch (type) {
      case "text":
      case "zone":
      case "integer":
      case "boolean":
      case "date":
        return { text, value };
      case "number": {
        const number = value === null ? null : Number(value);
        return { text, value: number !== null && Number.isFinite(number) ? number : null };
      }
      case "exact": {
        if (value === null) return { text: `CAST(${text} AS DECIMAL(38,0))`, value };
        const digits = String(value).trim();
        const declared = exactType(digits);
        if (declared === null) throw numberOutOfRange("Databricks", digits, "up to 38 digits");
        return { text: `CAST(${text} AS ${declared})`, value: digits };
      }
      case "local":
        return { text, value: value === null ? null : spaced(String(value)) };
      case "instant":
        return { text, value: value === null ? null : new Date(Number(value)).toISOString() };
      case "list":
        return noList("Databricks");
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
          const local = matches(column, ISO_LOCAL);
          const zoned = matches(column, ISO_ZONED);
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN TRY_CAST(SUBSTR(${column}, 1, 10) AS DATE) END)`,
              time: "date",
            };
          }
          const written = sql`REGEXP_REPLACE(${column}, '(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$', '')`;
          const instant = fromUtc(
            sql`(${isoReading(written)} - MAKE_DT_INTERVAL(0, 0, ${isoOffsetMinutes(column)}))`,
          );
          const reading = fromLocal(isoReading(column), context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        // Counted in microseconds; a count no timestamp holds is missing.
        case "epoch-seconds":
          return {
            sql: sql`TIMESTAMP_MICROS(TRY_CAST(${asDouble(column)} * 1000000 AS BIGINT))`,
            time: "instant",
          };
        case "epoch-ms":
          return {
            sql: sql`TIMESTAMP_MICROS(TRY_CAST(${asDouble(column)} * 1000 AS BIGINT))`,
            time: "instant",
          };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    readableWithinCalendar: true,
    // Every TIMESTAMP and TIMESTAMP_NTZ holds microseconds, or finer.
    finerThanMilliseconds: () => true,
    storedInstant: null,
    // Not run on a warehouse: a place stops at a time and counts the rows at it.
    exactTime: null,
    zoneRange: null,
    toLocal,
    fromLocal,
    shownLocal,
    dateToLocal: midnight,
    localToDate: day,
    truncate(local, unit, weekStart) {
      switch (unit) {
        case "minute":
        case "hour": {
          const span = word(SPANS, unit);
          return sql`(${EPOCH} + ${seconds(sql`FLOOR(${localSeconds(local)} / ${span}) * ${span}`)})`;
        }
        case "day":
          return midnight(day(local));
        case "week": {
          const back = sql`((EXTRACT(DAYOFWEEK FROM ${day(local)}) + 6 - ${weekStart}) % 7)`;
          return midnight(sql`DATE_ADD(${day(local)}, CAST(- ${back} AS INT))`);
        }
        default:
          return midnight(sql`TRUNC(${day(local)}, ${word(MONTHS, unit)})`);
      }
    },
    part: (local, part) => PARTS[part](local),
    addLocal: (local, amount, unit) =>
      unit === "day"
        ? sql`(${local} + MAKE_DT_INTERVAL(TRY_CAST(${amount} AS INT)))`
        : sql`(${local} + MAKE_YM_INTERVAL(0, TRY_CAST(${amount} AS INT)))`,
    // In microseconds: a day of an interval added to a TIMESTAMP may be one of the session's zone.
    addMinutes: (instant, minutes) =>
      sql`TIMESTAMP_MICROS(UNIX_MICROS(${instant}) + CAST(${minutes} AS BIGINT) * 60000000)`,
    epochMilliseconds: (instant) => sql`CAST(FLOOR(${instantSeconds(instant)} * 1000) AS BIGINT)`,
    epochSeconds: (value, kind) =>
      kind === "instant" ? instantSeconds(value) : localSeconds(value),
    now: () => raw("CURRENT_TIMESTAMP()"),
    // As text, whose form is documented where the API's own text of a time is not: an instant as
    // its reading on UTC, which the result is read by.
    output: (value, time) => {
      if (time === "date") return value;
      return sql`CAST(${time === "instant" ? utcReading(value) : value} AS STRING)`;
    },
  },
  orderKey: nullsLast,
  storedText,
  storedRead: (column, stored) =>
    stored.baseType === "float" ? storedDouble(column, stored.databaseType) : undefined,
  finite: (value) =>
    sql`(CASE WHEN ${value} > ${NEGATIVE_INFINITY} AND ${value} < ${INFINITY} THEN ${value} END)`,
  overflow: "infinity",
  floor: (value) => wholeDouble("FLOOR", value),
  divide: (a, b) => {
    const [dividend, divisor] = divisionOperands(databricks, asDouble, a, b);
    return quotientOf(dividend, divisor, b, (value) => sql`NULLIF(${value}, ${double(0)})`);
  },
  // DIV gives a BIGINT, truncated toward zero.
  intDivide: (a, b) => sql`(${a} DIV ${b})`,
  truncate: (value) => sql`CAST(${value} AS BIGINT)`,
  // Missing past 64 bits, whichever way the engine is set to cast one.
  toInteger: (value) => sql`TRY_CAST(${value} AS BIGINT)`,
  textMatch,
  definite: null,
  joinText: (parts) => sql`CONCAT(${join(parts, ", ")})`,
  output: (value) =>
    value.time === undefined ? value.sql : databricks.time.output(value.sql, value.time),
  limit: limitClause,
  offset: offsetClause,
  keyPresent: withinCalendar,
  keyTypes: [
    { baseType: "integer", pattern: "TINYINT|SMALLINT|INT|BIGINT", group: "whole" },
    { baseType: "decimal", pattern: "DECIMAL\\(\\d+,\\s*\\d+\\)", group: "same", identical: true },
    { baseType: "string", pattern: "STRING", group: "text", text: true },
    { baseType: "boolean", pattern: "BOOLEAN", group: "flag" },
    { baseType: "date", pattern: "DATE", group: "day" },
    { baseType: "datetime", pattern: "TIMESTAMP", group: "instant" },
    { baseType: "datetime", pattern: "TIMESTAMP_NTZ", group: "local" },
  ],
  // Only columns of the default collation are keys of text (`keyTypes`), which compare by bytes.
  keyText: (left, right) => sql`${left} = ${right}`,
  textOrderTotal: true,
  textBytes: { order: byBytes },
  mapError(error) {
    const state = String(errorField(error, "sqlState") ?? errorField(error, "code") ?? "");
    const message = String(errorField(error, "message") ?? "");
    const details = state === "" ? undefined : { sqlstate: state };
    if (state === "22003" || PAST_RANGE.test(message)) return numberOverflow(error, details);
    if (state === "42501" || /\bINSUFFICIENT_PERMISSIONS\b/.test(message)) {
      return new NoviError(
        "forbidden",
        "The account Novi signs in with may not read this. Ask the workspace's administrator to grant it.",
        details === undefined ? { cause: error } : { cause: error, details },
      );
    }
    if (/\bcancel/i.test(message)) return engineError("query-cancelled", error, details);
    return engineError("query-failed", error, details);
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    // Both quotes make strings, a backslash escaping in each but the raw ones.
    strings: [
      { quote: "'", backslash: true },
      { quote: '"', backslash: true },
    ],
    escapeStrings: false,
    rawStrings: true,
    dollarQuotes: false,
    identifierCase: "insensitive",
    identifiers: ["`"],
    catalogs: true,
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    executableComments: false,
    placeholders: {
      question: true,
      dollarNumber: false,
      named: [":"],
      numbered: ":p",
      paths: true,
    },
  },
  defaultTemporalStorage: "instant",
  session: {},
  nativeColumns: {
    ...namedColumns,
    // Names compare without case, quoted or not.
    key: (name) => name.toLowerCase(),
  },
  nativeTimes: [
    { pattern: /^TIMESTAMP_NTZ\b/i, time: "source-local" },
    { pattern: /^TIMESTAMP(?:_LTZ)?\b/i, time: "instant" },
  ],
};
