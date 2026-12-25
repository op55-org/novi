import { formatLocal, NoviError, type TimeUnit } from "@novi/core";
import type { WithheldFunctions } from "@novi/query";
import {
  binWriter,
  roundDigits,
  roundLarge,
  STANDARD_FUNCTIONS,
  substringBounds,
} from "../compile/functions.ts";
import type {
  CallContext,
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredText,
  TextMatch,
} from "../dialect.ts";
import { join, numberOutOfRange, param, raw, render, type Sql, sql, word } from "../sql.ts";
import { type CharTable, foldTable, lowerTable, upperTable } from "./case.ts";
import {
  divisionOperands,
  engineError,
  errorField,
  finiteRead,
  fitsInt64,
  fullDigits,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  noList,
  nullsLast,
  numberOverflow,
  offsetClause,
  plainOutput,
  spaced,
} from "./common.ts";

/**
 * Google BigQuery, in GoogleSQL. Written from Google's reference
 * (cloud.google.com/bigquery/docs/reference/standard-sql) and not yet run
 * against the service: where a rule below rests on a page of it, the comment
 * names the page.
 *
 * | Kind | BigQuery value |
 * | --- | --- |
 * | `instant` | A `TIMESTAMP`: a point in time, to the microsecond. |
 * | `source-local`, `report-local` | A `DATETIME`: a wall-clock reading, to the microsecond. |
 * | `date` | A `DATE`. |
 *
 * Conversions always name their zone, so a project's own default zone
 * (`default_time_zone`) changes nothing Novi writes; the zone hand-written
 * SQL falls back on is set to UTC by `SETTINGS`.
 *
 * BigQuery's double arithmetic fails a statement past a double's range, so
 * every step is written with the function that gives a missing value there
 * instead (`SAFE_ADD` and the rest: mathematical_functions).
 */

/** What every statement is run with, which the driver sends (`connectionProperties`). */
const SETTINGS = { time_zone: "UTC" } as const;

const INFINITY = raw("CAST('inf' AS FLOAT64)");
const NEGATIVE_INFINITY = raw("CAST('-inf' AS FLOAT64)");
const UTC = raw("'UTC'");

/** A string constant of Novi's own, its backslashes, quotes, and line breaks escaped (lexical structure, "Escape sequences"). */
const text = (value: string): Sql =>
  raw(
    `'${value
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "\\'")
      .replaceAll("\t", "\\t")
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n")}'`,
  );

/** A path to a table or a column of a dataset in another project whose name holds its domain (`example.com:shop.sales`). */
const DOMAIN_PROJECT = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+:[a-z][a-z0-9-]*(?=\.)/;

/**
 * A name as BigQuery reads it. No name of a project, dataset, table, or
 * column holds a dot (docs/schemas, "Flexible column names"; docs/datasets;
 * docs/tables), so a dotted one is a path the driver reports as one name: a
 * dataset of another project (`shop.sales`), or a field inside a record
 * column (`device.category`). Each part is quoted by itself: inside one pair
 * of backticks a column's path would be read as one name. A backslash
 * escapes inside a quoted name, and doubling a backtick does not.
 */
function quoteIdentifier(name: string): string {
  if (name === "" || name.includes("\u0000")) {
    throw new NoviError(
      "invalid-query",
      "A table or column name is empty, or contains a character that cannot be written.",
    );
  }
  const domain = DOMAIN_PROJECT.exec(name)?.[0];
  const parts =
    domain === undefined ? name.split(".") : [domain, ...name.slice(domain.length + 1).split(".")];
  // An empty part is no name, so the dots are the name's own: quoted whole, it matches nothing.
  const quoted = parts.includes("") ? [name] : parts;
  return quoted
    .map(
      (part) =>
        `\`${part
          .replaceAll("\\", "\\\\")
          .replaceAll("`", "\\`")
          .replaceAll("\n", "\\n")
          .replaceAll("\r", "\\r")}\``,
    )
    .join(".");
}

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

const double = (value: Sql): Sql => sql`CAST(${value} AS FLOAT64)`;

/** A number as a double: decimals are cast, since BigQuery's functions of a decimal give a decimal. */
const asDouble = (value: Compiled): Sql => (value.type === "float" ? value.sql : double(value.sql));

/** Characters replaced one by one by a table of Novi's, which holds no quote or backslash. */
const translate = (value: Sql, table: CharTable): Sql =>
  sql`TRANSLATE(${value}, ${text(table.from)}, ${text(table.to)})`;

let folding: Map<string, string> | undefined;

/** Unicode's simple case folding of a constant, by the table `translate` folds a column with. */
function foldText(value: string): string {
  if (folding === undefined) {
    const { from, to } = foldTable();
    const target = [...to];
    folding = new Map([...from].map((char, index) => [char, target[index] as string]));
  }
  let folded = "";
  for (const char of value) folded += folding.get(char) ?? char;
  return folded;
}

/**
 * `LIKE`, whose pattern escapes `%`, `_`, and a backslash with a backslash
 * and takes no `ESCAPE` clause (operators, "LIKE operator"). Ignoring case,
 * both sides are folded: a constant here, and anything else by the same
 * table in SQL.
 */
function textMatch(value: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
  const fold = (each: Sql) => (caseSensitive ? each : translate(each, foldTable()));
  const before = where === "starts" ? "" : "%";
  const after = where === "ends" ? "" : "%";
  const constant = needle.literal?.value;
  if (typeof constant === "string") {
    const escaped = (caseSensitive ? constant : foldText(constant)).replace(/[\\%_]/g, "\\$&");
    return sql`(${fold(value)} LIKE ${param(`${before}${escaped}${after}`, "text")})`;
  }
  const escaped = sql`REPLACE(REPLACE(REPLACE(${fold(needle.sql)}, ${text("\\")}, ${text("\\\\")}), '%', ${text("\\%")}), '_', ${text("\\_")})`;
  const parts = [before && text(before), escaped, after && text(after)].filter(
    (part): part is Sql => part !== "",
  );
  return sql`(${fold(value)} LIKE CONCAT(${join(parts, ", ")}))`;
}

/**
 * A value as text, as BigQuery writes it. A record, a list, or JSON is its
 * JSON, and bytes are in base64. TO_JSON_STRING gives a missing value the
 * text `null` (json_functions, "JSON encodings"), which here stays missing.
 */
function asText(value: Compiled): Sql {
  if (value.type === "string") return value.sql;
  if (value.type === "json") {
    return sql`(CASE WHEN ${value.sql} IS NOT NULL THEN TO_JSON_STRING(${value.sql}) END)`;
  }
  if (value.type === "binary") return sql`TO_BASE64(${value.sql})`;
  return sql`CAST(${value.sql} AS STRING)`;
}

/**
 * A number as its shortest decimal, which is how it shows, in the type that
 * holds 38 places on either side of the point: exact for a whole number or a
 * decimal, and for a double the decimal that reads back as it. Missing for a
 * number with more digits before the point.
 */
const shortest = (value: Sql): Sql => sql`SAFE_CAST(CAST(${value} AS STRING) AS BIGNUMERIC)`;

const SAFE = { "+": "SAFE_ADD", "-": "SAFE_SUBTRACT", "*": "SAFE_MULTIPLY" } as const;

/** How many digits follow the point of a decimal at most: `BIGNUMERIC`'s 38, `NUMERIC`'s 9, or its declared places. */
const MOST_PLACES = 38;

/** The digits after the point an exact number may have; undefined where Novi was not told its type. */
function placesOf(value: Compiled): number | undefined {
  if (value.type === "integer") return 0;
  if (value.digits !== undefined) return value.digits.scale;
  const constant = value.literal?.value;
  if (constant === null) return 0;
  if (typeof constant === "string" || typeof constant === "number") {
    return fullDigits(constant)?.places.length;
  }
  const type = /^(BIG)?NUMERIC(?:\((\d+)(?:,\s*(\d+))?\))?$/i.exec(value.databaseType ?? "");
  if (type === null) return undefined;
  const [, big, precision, scale] = type;
  if (precision !== undefined) return Number(scale ?? 0);
  return big === undefined ? 9 : MOST_PLACES;
}

/** What Novi records of a decimal it computed: at most `scale` places, and as many digits as the type has. */
const exact = (value: Sql, scale: number | undefined): Compiled =>
  scale === undefined
    ? { sql: value, type: "decimal" }
    : { sql: value, type: "decimal", digits: { precision: 76, scale } };

const TOO_MANY_PLACES =
  "BigQuery cannot multiply these numbers exactly: together they are declared with more digits than it computes exactly (38 after the point). Multiply fewer of them in one step, ask an administrator for column types with fewer places, or use “As a number” on one of them to compute approximately.";

/**
 * `+`, `-`, and `*`. Doubles through the functions that give a missing value
 * past a double's range. Whole numbers with BigQuery's operators, which fail
 * past 64 bits rather than wrap. Decimals exactly: a sum keeps every place of
 * both; a product of two `NUMERIC`s would be rounded to nine places, so it is
 * computed as a `BIGNUMERIC`, and refused where its places could pass the 38
 * that one holds (data types, "Decimal types").
 */
const arithmetic =
  (operator: "+" | "-" | "*"): FunctionWriter =>
  (context) => {
    const { args, call } = context;
    const [head, ...rest] = args as [Compiled, ...Compiled[]];
    if (rest.length === 0) {
      const negated = sql`(- ${head.sql})`;
      return call.type === "decimal"
        ? exact(negated, placesOf(head))
        : { sql: negated, type: call.type };
    }
    if (call.type === "float") {
      const name = raw(SAFE[operator]);
      const value = rest.reduce((sum, next) => sql`${name}(${sum}, ${next.sql})`, head.sql);
      return { sql: value, type: "float" };
    }
    const written = (operands: Sql[]) => sql`(${join(operands, ` ${operator} `)})`;
    if (call.type !== "decimal") {
      return { sql: written(args.map((arg) => arg.sql)), type: call.type };
    }
    const places = args.map(placesOf);
    if (operator !== "*") {
      const known = places.every((each) => each !== undefined);
      return exact(
        written(args.map((arg) => arg.sql)),
        known ? Math.max(...(places as number[])) : undefined,
      );
    }
    const scale = places.reduce<number>((sum, each) => sum + (each ?? MOST_PLACES), 0);
    if (scale > MOST_PLACES) return context.unsupported(TOO_MANY_PLACES);
    return exact(written(args.map((arg) => sql`CAST(${arg.sql} AS BIGNUMERIC)`)), scale);
  };

/** An aggregate or a function of one decimal that keeps its places, as `write` writes it for any number. */
const keepingPlaces =
  (write: FunctionWriter): FunctionWriter =>
  (context) => {
    const compiled = write(context);
    if (compiled.type !== "decimal" || compiled.digits !== undefined) return compiled;
    const scales = context.args.flatMap((arg) => {
      if (arg.type !== "decimal" && arg.type !== "integer") return [];
      return [placesOf(arg)];
    });
    if (scales.length === 0 || scales.some((scale) => scale === undefined)) return compiled;
    const scale = Math.max(...(scales as number[]));
    return { ...compiled, digits: { precision: 76, scale } };
  };

/**
 * `round`. Halves go away from zero for every type (mathematical_functions,
 * "ROUND"). A double is rounded as the shortest decimal that reads back as
 * it (`shortest`), so 1.005 to two places is 1.01.
 */
const round: FunctionWriter = (context) => {
  const value = first(context);
  const places = roundDigits(context);
  const digits = raw(String(places));
  const type = context.call.type;
  if (value.type === "float") {
    const rounded = double(sql`ROUND(${shortest(value.sql)}, ${digits})`);
    const large = roundLarge(value.sql, places, rounded);
    const result = sql`(CASE WHEN ABS(${value.sql}) >= 1e19 THEN ${large} ELSE ${rounded} END)`;
    return type === "integer"
      ? { sql: sql`CAST(${result} AS INT64)`, type }
      : { sql: result, type: "float" };
  }
  // ROUND of a whole number gives a double, which would lose digits past 2^53.
  const number = value.type === "integer" ? sql`CAST(${value.sql} AS NUMERIC)` : value.sql;
  const rounded = sql`ROUND(${number}, ${digits})`;
  if (type === "integer") return { sql: sql`CAST(${rounded} AS INT64)`, type };
  return exact(rounded, Math.max(0, places));
};

/**
 * A continuous percentile. BigQuery's `PERCENTILE_CONT` is a window function
 * only, and its `APPROX_QUANTILES` is approximate, so the values are gathered
 * in order (`ARRAY_AGG`, which leaves missing ones out) and the two beside
 * the place asked for are read. A place that is a value's own gives that
 * value, and one between two the lower and the step to the next, as every
 * engine interpolates: missing where the step is past a double's range. A
 * group's values are held in one array, which
 * BigQuery limits to 100 MB (some twelve million numbers): a larger group
 * fails, saying it ran out of resources (aggregate_functions, "ARRAY_AGG";
 * quotas, "Maximum row size").
 */
const percentile =
  (fraction: (context: CallContext) => Sql): FunctionWriter =>
  (context) => {
    const value = asDouble(first(context));
    const place = sql`(${fraction(context)} * (COUNT(${value}) - 1))`;
    const values = sql`ARRAY_AGG(${value} IGNORE NULLS ORDER BY ${value})`;
    const at = (index: Sql) => sql`${values}[SAFE_OFFSET(CAST(${index} AS INT64))]`;
    const low = at(sql`FLOOR(${place})`);
    const high = at(sql`FLOOR(${place}) + 1`);
    const step = sql`SAFE_MULTIPLY(SAFE_SUBTRACT(${high}, ${low}), ${place} - FLOOR(${place}))`;
    return {
      sql: sql`(CASE WHEN ${place} = FLOOR(${place}) THEN ${low} ELSE SAFE_ADD(${low}, ${step}) END)`,
      type: "float",
      nonFinite: false,
    };
  };

/**
 * A variance or a standard deviation of whole numbers or decimals, each of
 * which a `BIGNUMERIC` holds exactly: over that type BigQuery calls its own
 * stable, and over doubles "potentially unstable"
 * (statistical_aggregate_functions, "VAR_SAMP"). See `WITHHELD`.
 */
const spread =
  (name: "VAR_SAMP" | "STDDEV_SAMP"): FunctionWriter =>
  (context) => ({
    sql: sql`${raw(name)}(CAST(${first(context).sql} AS BIGNUMERIC))`,
    type: "float",
    nonFinite: false,
  });

/**
 * What BigQuery does not compute by the rules every engine shares:
 *
 * - The spread of doubles. Its own is not stable over them, and the type it
 *   is stable over holds neither the smallest doubles nor the largest.
 * - The distinct values of JSON, a list, or a record, by either count: JSON
 *   cannot be grouped, a list and a record only by a GROUP BY or a SELECT
 *   DISTINCT (data types, "Groupable data types"), and
 *   APPROX_COUNT_DISTINCT takes neither (approximate_aggregate_functions).
 */
const WITHHELD: WithheldFunctions = {
  variance: ["float"],
  stddev: ["float"],
  "count-distinct": ["json"],
  "approx-distinct": ["json"],
};

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  "+": arithmetic("+"),
  "-": arithmetic("-"),
  "*": arithmetic("*"),
  abs: keepingPlaces(STANDARD_FUNCTIONS.abs as FunctionWriter),
  floor: keepingPlaces(STANDARD_FUNCTIONS.floor as FunctionWriter),
  ceil: keepingPlaces(STANDARD_FUNCTIONS.ceil as FunctionWriter),
  case: keepingPlaces(STANDARD_FUNCTIONS.case as FunctionWriter),
  coalesce: keepingPlaces(STANDARD_FUNCTIONS.coalesce as FunctionWriter),
  sum: keepingPlaces(STANDARD_FUNCTIONS.sum as FunctionWriter),
  min: keepingPlaces(STANDARD_FUNCTIONS.min as FunctionWriter),
  max: keepingPlaces(STANDARD_FUNCTIONS.max as FunctionWriter),
  bin: keepingPlaces(binWriter()),
  round,
  // SAFE. gives a missing value for an error of the function itself: a
  // negative base to a fraction, zero to a negative power, and a result past
  // the largest double. One too small to hold is zero (POW, EXP).
  power: (context) => {
    const [base, exponent] = context.args as [Compiled, Compiled];
    return { sql: sql`SAFE.POW(${asDouble(base)}, ${asDouble(exponent)})`, type: "float" };
  },
  exp: (context) => ({ sql: sql`SAFE.EXP(${asDouble(first(context))})`, type: "float" }),
  sqrt: (context) => ({ sql: sql`SAFE.SQRT(${asDouble(first(context))})`, type: "float" }),
  log: (context) => ({ sql: sql`SAFE.LOG10(${asDouble(first(context))})`, type: "float" }),
  // An average of decimals would be rounded to nine places.
  avg: (context) => {
    const value = first(context);
    const number = value.type === "decimal" ? double(value.sql) : value.sql;
    return { sql: sql`AVG(${number})`, type: "float" };
  },
  median: percentile(() => raw("0.5")),
  percentile: percentile((context) => param(Number(context.call.options.p), "number")),
  variance: spread("VAR_SAMP"),
  stddev: spread("STDDEV_SAMP"),
  "approx-distinct": (context) => ({
    sql: sql`APPROX_COUNT_DISTINCT(${first(context).sql})`,
    type: "integer",
  }),
  // BigQuery's own LOWER and UPPER follow Unicode's tables of a version it
  // does not name, and may map one letter to several.
  lower: (context) => ({ sql: translate(first(context).sql, lowerTable()), type: "string" }),
  upper: (context) => ({ sql: translate(first(context).sql, upperTable()), type: "string" }),
  // Without its second argument TRIM removes every kind of whitespace.
  trim: (context) => ({ sql: sql`TRIM(${first(context).sql}, ' ')`, type: "string" }),
  substring: (context) => {
    const [value, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const { begin, count } = substringBounds(context, start, length);
    const bounds = count === undefined ? begin : sql`${begin}, ${count}`;
    return { sql: sql`SUBSTR(${value.sql}, ${bounds})`, type: "string" };
  },
  concat: (context) => ({
    sql: sql`CONCAT(${join(
      context.args.map((arg) => sql`COALESCE(${asText(arg)}, '')`),
      ", ",
    )})`,
    type: "string",
  }),
  "to-text": (context) => ({ sql: asText(first(context)), type: "string" }),
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") return { sql: asDouble(value), type: "float" };
    const trimmed = sql`TRIM(${value.sql}, ${text(" \t\r\n")})`;
    // What a cast gives for text past the largest double is not documented:
    // SAFE_CAST makes an error missing, and an infinity is made so where it is used.
    return {
      sql: sql`(CASE WHEN REGEXP_CONTAINS(${value.sql}, ${text(NUMBER_GRAMMAR)}) THEN SAFE_CAST(${trimmed} AS FLOAT64) END)`,
      type: "float",
      nonFinite: true,
    };
  },
};

const PARTS: Record<ClockPart, string> = {
  year: "YEAR",
  quarter: "QUARTER",
  month: "MONTH",
  day: "DAY",
  hour: "HOUR",
  minute: "MINUTE",
  second: "SECOND",
  dow: "DAYOFWEEK",
  doy: "DAYOFYEAR",
};

const TRUNC_UNITS: Record<Exclude<TimeUnit, "week">, string> = {
  minute: "MINUTE",
  hour: "HOUR",
  day: "DAY",
  month: "MONTH",
  quarter: "QUARTER",
  year: "YEAR",
};

const ADD_UNITS = { day: "DAY", month: "MONTH" } as const;

/** A zone's name as SQL: UTC written, any other bound. */
const zone = (name: string): Sql => (name === "UTC" ? UTC : param(name, "zone"));

const toLocal = (instant: Sql, name: string): Sql => sql`DATETIME(${instant}, ${zone(name)})`;

/**
 * A wall-clock time in a zone as an instant. BigQuery's own rule is Novi's
 * (R2): of two instants that show a reading, the earlier; and one a change
 * skips is moved on by the length of the gap, which is the reading with the
 * offset before the change (conversion_functions, "CAST AS TIMESTAMP").
 */
const fromLocal = (local: Sql, name: string): Sql => sql`TIMESTAMP(${local}, ${zone(name)})`;

/**
 * A number since 1970, `micros` microseconds to each one of it, as an
 * instant: the microsecond it falls in, before 1970 too, since a cast to a
 * whole number rounds and could reach the next minute (conversion_functions,
 * "CAST AS INT64"). Computed on the number as it shows, so 1.001 seconds is
 * 1001000 microseconds and not one fewer. Missing outside the years 1 to
 * 9999.
 */
const fromEpoch = (value: Sql, micros: number): Sql =>
  sql`SAFE.TIMESTAMP_MICROS(SAFE_CAST(FLOOR(SAFE_MULTIPLY(${shortest(value)}, ${raw(String(micros))})) AS INT64))`;

/**
 * ISO text's date and time to the millisecond, as text BigQuery casts:
 * seconds are not optional there, and digits past its microseconds are an
 * error, so `:00` is added and a fraction is cut (data types, "Canonical
 * format").
 */
const isoReading = (value: Sql): Sql =>
  sql`CONCAT(SUBSTR(${value}, 1, 16), COALESCE(REGEXP_EXTRACT(${value}, '^.{16}(:[0-9]{2}(?:[.][0-9]{1,3})?)'), ':00'))`;

/** ISO text's offset as BigQuery reads one, `+0530` as `+05:30`; `Z` is `+00`. */
const isoOffset = (value: Sql): Sql =>
  sql`REGEXP_REPLACE(COALESCE(REGEXP_EXTRACT(${value}, '[+-][0-9:]+$'), '+00'), '^(...)([0-9]{2})$', ${text("\\1:\\2")})`;

/** The kind of type a time of the kind `value` holds is, as `TimeDialect.exactTime` reads it back. */
const timeType = (value: Compiled): Sql =>
  raw(value.time === "instant" ? "TIMESTAMP" : value.time === "date" ? "DATE" : "DATETIME");

/** A collated text column, as the driver names its type. */
const COLLATED = /^STRING(?:\(\d+\))? COLLATE /i;

/**
 * Stored types offered as text that do not behave as text. A text column
 * with a collation of its own compares without case; its text without the
 * collation compares as text does everywhere. A place, a span, and a range
 * are read as BigQuery writes them (geography_functions, "ST_ASTEXT";
 * conversion_functions, "CAST AS STRING").
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (COLLATED.test(databaseType)) return { sql: sql`COLLATE(${column}, '')`, column };
  if (/^GEOGRAPHY$/i.test(databaseType)) return { sql: sql`ST_ASTEXT(${column})`, column };
  if (/^(?:INTERVAL|RANGE<.*>)$/i.test(databaseType)) {
    return { sql: sql`CAST(${column} AS STRING)`, column };
  }
  return undefined;
}

/** Whether a decimal's digits fit a `BIGNUMERIC` surely: 38 before the point and 38 after. */
function fitsBigNumeric(value: string): boolean {
  const digits = fullDigits(value);
  return digits !== null && digits.whole.length <= 38 && digits.places.length <= 38;
}

/** Whether `name` is what BigQuery calls a later output of the name `first`: `a_1` of `a`. */
const isNumbered = (name: string, first: string): boolean =>
  name.startsWith(`${first}_`) && /^\d+$/.test(name.slice(first.length + 1));

export const bigquery: Dialect = {
  id: "bigquery",
  displayName: "Google BigQuery",
  // Quotas, "Query jobs": 10,000 parameters, and a statement of 1 MB.
  maxParams: 10_000,
  maxStatementBytes: 1_000_000,
  maxInList: 10_000,
  orderByOutputs: "alias",
  orderByInputs: "select",
  // When a row arrived. No table may have a column of either name.
  outsideStar: (column) => /^_PARTITION(TIME|DATE)$/i.test(column),
  // Rows are kept in no order a statement without a sort reads them in.
  freeOrder: null,
  fence: null,
  // Whether a subquery's columns are copied into their uses is not documented.
  mergesSubqueries: true,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text compares by its code points, and a collated column is read without its collation.
  departures: new Set(),
  functions,
  withheld: WITHHELD,
  quoteIdentifier,
  namesParams: true,
  bind(index, value, type) {
    const bound = { text: `@p${index}`, value };
    switch (type) {
      case "exact": {
        const digits = String(value);
        if (!fitsInt64(digits) && !fitsBigNumeric(digits)) {
          throw numberOutOfRange(
            "BigQuery",
            digits,
            "at most 38 digits before the point and 38 after it",
          );
        }
        return bound;
      }
      case "instant":
        return { ...bound, value: `${spaced(formatLocal(value as number, "UTC"))}+00:00` };
      case "local":
        return { ...bound, value: spaced(String(value)) };
      case "list":
        return noList("BigQuery");
      default:
        return bound;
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
          const local = sql`REGEXP_CONTAINS(${column}, ${text(ISO_LOCAL)})`;
          const zoned = sql`REGEXP_CONTAINS(${column}, ${text(ISO_ZONED)})`;
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN SAFE_CAST(SUBSTR(${column}, 1, 10) AS DATE) END)`,
              time: "date",
            };
          }
          const instant = sql`SAFE_CAST(CONCAT(${isoReading(column)}, ${isoOffset(column)}) AS TIMESTAMP)`;
          const day = sql`SAFE_CAST(${column} AS DATETIME)`;
          const reading = sql`SAFE_CAST(${isoReading(column)} AS DATETIME)`;
          const shown = fromLocal(
            sql`(CASE WHEN LENGTH(${column}) = 10 THEN ${day} ELSE ${reading} END)`,
            context.sourceZone,
          );
          return {
            sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${shown} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          return { sql: fromEpoch(column, 1_000_000), time: "instant" };
        case "epoch-ms":
          return { sql: fromEpoch(column, 1_000), time: "instant" };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    // Every TIMESTAMP and DATETIME holds microseconds.
    finerThanMilliseconds: () => true,
    storedInstant: null,
    // A TIMESTAMP's text ends with its offset, so it reads back in any default zone.
    exactTime: {
      write: (value) => sql`CAST(${value.sql} AS STRING)`,
      read: (written, value) => sql`CAST(${param(written, "text")} AS ${timeType(value)})`,
    },
    zoneRange: null,
    toLocal,
    fromLocal,
    shownLocal: (local, name) => toLocal(fromLocal(local, name), name),
    dateToLocal: (date) => sql`DATETIME(${date})`,
    localToDate: (local) => sql`DATE(${local})`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return sql`DATETIME_TRUNC(${local}, ${word(TRUNC_UNITS, unit)})`;
      // DAYOFWEEK counts from 1 for Sunday.
      const back = sql`MOD(EXTRACT(DAYOFWEEK FROM ${local}) + 6 - ${weekStart}, 7)`;
      // The week that holds 0001-01-01 may start before the first day BigQuery has.
      return sql`SAFE.DATETIME_SUB(DATETIME_TRUNC(${local}, DAY), INTERVAL ${back} DAY)`;
    },
    part: (local, part) =>
      part === "dow"
        ? sql`(EXTRACT(DAYOFWEEK FROM ${local}) - 1)`
        : sql`EXTRACT(${word(PARTS, part)} FROM ${local})`,
    addLocal: (local, amount, unit) =>
      sql`DATETIME_ADD(${local}, INTERVAL ${amount} ${word(ADD_UNITS, unit)})`,
    addMinutes: (instant, minutes) => sql`TIMESTAMP_ADD(${instant}, INTERVAL ${minutes} MINUTE)`,
    // Microseconds over a million in a NUMERIC, whose nine places hold them exactly.
    epochSeconds: (value, kind) =>
      sql`(CAST(UNIX_MICROS(${kind === "local" ? fromLocal(value, "UTC") : value}) AS NUMERIC) / 1000000)`,
    // Rounds down, before 1970 too (timestamp_functions, "UNIX_MILLIS").
    epochMilliseconds: (instant) => sql`UNIX_MILLIS(${instant})`,
    now: () => raw("CURRENT_TIMESTAMP()"),
    output: (value) => value,
  },
  aggregateConflict: null,
  orderKey: nullsLast,
  // Missing for a divisor of zero and for a quotient past the range.
  divide: (a, b) => {
    const [dividend, divisor] = divisionOperands(bigquery, double, a, b);
    return sql`SAFE_DIVIDE(${dividend}, ${divisor})`;
  },
  intDivide: (a, b) => sql`DIV(${a}, ${b})`,
  // There is no % operator.
  remainder: (a, b) => sql`MOD(${a}, ${b})`,
  truncate: (value) => sql`CAST(TRUNC(${value}) AS INT64)`,
  toInteger: (value) => sql`CAST(${value} AS INT64)`,
  textMatch,
  storedText,
  // Comparisons with NaN are false (data types, "Floating point types").
  storedRead: (column, stored) =>
    stored.baseType === "float"
      ? finiteRead(column, NEGATIVE_INFINITY, INFINITY, undefined, true)
      : undefined,
  finite: (value) =>
    sql`(CASE WHEN ${value} > ${NEGATIVE_INFINITY} AND ${value} < ${INFINITY} THEN ${value} END)`,
  overflow: "missing",
  definite: null,
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(bigquery, value),
  limit: limitClause,
  offset: offsetClause,
  keyTypes: [
    { baseType: "integer", pattern: "INT64", group: "number" },
    {
      // A whole number and either decimal type compare as BIGNUMERICs, exactly.
      baseType: "decimal",
      pattern: "(?:BIG)?NUMERIC(?:\\(\\d+(?:,\\s*\\d+)?\\))?",
      group: "number",
    },
    { baseType: "string", pattern: "STRING(?:\\(\\d+\\))?", group: "text", text: true },
    { baseType: "boolean", pattern: "BOOL", group: "flag" },
    { baseType: "date", pattern: "DATE", group: "day" },
    { baseType: "time", pattern: "TIME", group: "time" },
    { baseType: "datetime", pattern: "DATETIME", group: "local" },
    { baseType: "datetime", pattern: "TIMESTAMP", group: "instant" },
    { baseType: "binary", pattern: "BYTES(?:\\(\\d+\\))?", group: "bytes" },
  ],
  // Only columns without a collation are keys, and those compare exactly.
  keyText: (field, key) => sql`${field} = ${key}`,
  textOrderTotal: true,
  textBytes: { order: (value) => sql`CAST(${value} AS BYTES)` },
  mapError(error) {
    const reason = String(errorField(error, "reason") ?? "");
    const message = String(errorField(error, "message") ?? "");
    const details = reason === "" ? undefined : { reason };
    if (reason === "stopped") return engineError("query-cancelled", error, details);
    if (reason === "timeout") return engineError("query-timeout", error, details);
    if (reason === "accessDenied") {
      return new NoviError(
        "forbidden",
        "The service account Novi signs in with may not read this. Ask the project's administrator to grant it.",
        details === undefined ? { cause: error } : { cause: error, details },
      );
    }
    if (reason === "backendError" || reason === "internalError") {
      return engineError("datasource-unavailable", error, details);
    }
    if (/\boverflow\b|out of range|bad int64 value/i.test(message)) {
      return numberOverflow(error, details);
    }
    return engineError("query-failed", error, details);
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    // Lexical structure: either quote, one or three of it, and backslash escapes in each.
    strings: [
      { quote: "'", backslash: true, triple: true },
      { quote: '"', backslash: true, triple: true },
    ],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ["`"],
    identifierBackslash: true,
    dashCommentNeedsSpace: false,
    hashComments: true,
    nestedBlockComments: false,
    executableComments: false,
    placeholders: { question: true, dollarNumber: false, named: ["@"] },
  },
  defaultTemporalStorage: "instant",
  nativeColumns: {
    reference: "qualified",
    key: (name) => name.toLowerCase(),
    // Only a declared length differs, which changes nothing that is computed.
    compatible: (type, before, after) =>
      type === "string" &&
      /^STRING(?:\(\d+\))?$/i.test(before) &&
      /^STRING(?:\(\d+\))?$/i.test(after),
    // A WITH takes no column list (query-syntax, "Non-recursive CTEs"), and a
    // UNION takes its names from its first query: here, one of no rows whose
    // NULLs take the types of the second.
    byPlace: (query, names) =>
      sql`SELECT ${join(
        names.map((name) => sql`NULL AS ${name}`),
        ", ",
      )} FROM (SELECT 1 AS one) WHERE FALSE UNION ALL (\n${query}\n)`,
    // An output with no name is reported as f0_, and the second of two alike
    // as a_1 (query-syntax, "Duplicate aliases"): the first keeps its name,
    // which then stands for both in the query around them.
    invented: (name, names) => {
      if (/^f\d+_$/.test(name)) return true;
      const own = name.toLowerCase();
      return names.some((each) => {
        const other = each.toLowerCase();
        return isNumbered(own, other) || isNumbered(other, own);
      });
    },
    // A dry run gives the columns and reads nothing; a LIMIT 0 would be billed for the whole read.
    describe: (query, dialect) => ({ ...render(query, dialect), describeOnly: true }),
  },
  nativeTimes: [
    { pattern: /^TIMESTAMP(?:\(\d+\))?$/i, time: "instant" },
    { pattern: /^DATETIME$/i, time: "source-local" },
  ],
  session: { settings: SETTINGS },
};
