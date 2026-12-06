import type { TimeUnit } from "@novi/core";
import {
  binWriter,
  roundDigits,
  STANDARD_FUNCTIONS,
  widenedArithmetic,
} from "../compile/functions.ts";
import type {
  CallContext,
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredText,
} from "../dialect.ts";
import { join, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  engineError,
  errorField,
  ISO_LOCAL,
  ISO_ZONED,
  likeMatch,
  limitClause,
  NUMBER_GRAMMAR,
  nullsLast,
  numberOverflow,
  PAST_MILLISECONDS,
  plainOutput,
  quoted,
  quoteWith,
  scaleOf,
  spaced,
  translateFold,
} from "./common.ts";

/** DuckDB, with its ICU time zones. */

/** DuckDB's whole-number types a `HUGEINT` holds and a `BIGINT` does not. */
const HUGE = new Set(["UBIGINT", "HUGEINT"]);

const UNSIGNED_HUGE =
  "DuckDB cannot compute with UHUGEINT numbers exactly, so Novi does not offer this calculation on them.";

/**
 * A whole number as the type DuckDB computes it in without cutting it to
 * its own: `BIGINT`, or `HUGEINT` for the types a `BIGINT` cannot hold.
 * DuckDB keeps arithmetic on a type in that type and fails past it (two
 * `TINYINT`s cannot add up to 128); in the wider type a result fails only
 * past it. A value whose type is not known is taken as at most a `BIGINT`,
 * and fails, not wraps, where it is not. `UHUGEINT` is refused.
 */
function wide(value: Compiled, context: CallContext): Sql {
  const type = value.databaseType?.toUpperCase();
  if (type === "UHUGEINT") return context.unsupported(UNSIGNED_HUGE).sql;
  if (type !== undefined && HUGE.has(type)) return sql`CAST(${value.sql} AS HUGEINT)`;
  return sql`CAST(${value.sql} AS BIGINT)`;
}

/** Whole numbers widened (`wide`); the result says it is a `HUGEINT` where an operand became one. */
const wideTagged =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    const huge = context.args.some(
      (arg) => arg.type === "integer" && HUGE.has(arg.databaseType?.toUpperCase() ?? ""),
    );
    return huge && written.type === "integer" ? { ...written, databaseType: "HUGEINT" } : written;
  };

const arithmetic = widenedArithmetic(wide);

const zone = (name: string): Sql => param(name, "zone");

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
  minute: "'minute'",
  hour: "'hour'",
  day: "'day'",
  month: "'month'",
  quarter: "'quarter'",
  year: "'year'",
};

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`, for a change of any size. ICU reads a reading
 * the zone skips with the offset before the change, as the rule does, but
 * one it shows twice as the second instant. The reading read with the
 * offset of a day before (`earlier`: the reading a day earlier, read, and
 * 24 hours on) is the first instant whenever it shows the reading again;
 * otherwise ICU's reading stands.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return sql`TIMEZONE('UTC', ${local})`;
  const at = zone(name);
  const earlier = sql`(TIMEZONE(${at}, ${local} - INTERVAL 1 DAY) + INTERVAL 24 HOUR)`;
  return sql`(CASE WHEN TIMEZONE(${at}, ${earlier}) = ${local} THEN ${earlier} ELSE TIMEZONE(${at}, ${local}) END)`;
}

/**
 * `TimeDialect.shownLocal`: ICU's own reading moves a skipped reading past
 * the change, as `fromLocal` does, and either of two instants shows a
 * reading shown twice.
 */
const shownLocal = (local: Sql, name: string): Sql =>
  sql`TIMEZONE(${zone(name)}, TIMEZONE(${zone(name)}, ${local}))`;

const matches = (text: Sql, pattern: string): Sql =>
  sql`REGEXP_FULL_MATCH(${text}, ${quoted(pattern)})`;

const isUnsignedHuge = (value: Compiled): boolean =>
  value.type === "integer" && value.databaseType?.toUpperCase() === "UHUGEINT";

/** A whole-number constant's value, exactly; undefined for anything else. */
function wholeConstant(value: Compiled): bigint | undefined {
  const constant = value.literal?.value;
  if (typeof constant === "number" && Number.isInteger(constant)) return BigInt(constant);
  if (
    typeof constant === "string" &&
    value.literal?.as === "number" &&
    /^[-+]?\d+$/.test(constant.trim())
  ) {
    return BigInt(constant.trim());
  }
  return undefined;
}

/**
 * A comparison with a `UHUGEINT`, which DuckDB makes by casting both sides
 * to `HUGEINT` and fails on values past it: a whole-number constant of zero
 * or more is cast to `UHUGEINT` instead, so the column is compared as
 * stored; one below zero, which no such value equals, is compared with the
 * column as a double, whose order is the same there, or left out of a
 * list. Another whole number
 * cannot be compared exactly and is refused; doubles compare as doubles.
 */
function unsignedHuge(writer: FunctionWriter): FunctionWriter {
  return (context) => {
    if (!context.args.some(isUnsignedHuge)) return writer(context);
    const huge = context.args.find(isUnsignedHuge) as Compiled;
    let negative = false;
    const args: Compiled[] = [];
    for (const arg of context.args) {
      const constant = arg === huge ? undefined : wholeConstant(arg);
      if (constant !== undefined && constant >= 0n) {
        args.push({ ...arg, sql: sql`CAST(${arg.sql} AS UHUGEINT)` });
      } else if (constant !== undefined) {
        if (context.call.fn.name === "in") continue;
        negative = true;
        args.push(arg);
      } else if (arg.type === "integer" && !isUnsignedHuge(arg) && arg.literal?.value !== null) {
        return context.unsupported(UNSIGNED_HUGE);
      } else args.push(arg);
    }
    const rewritten = negative
      ? args.map((arg) =>
          isUnsignedHuge(arg)
            ? { ...arg, sql: sql`CAST(${arg.sql} AS DOUBLE)`, type: "float" as const }
            : arg,
        )
      : args;
    return writer({ ...context, args: rewritten });
  };
}

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  ...Object.fromEntries(
    ["=", "!=", "<", "<=", ">", ">=", "in"].map((name) => [
      name,
      unsignedHuge(STANDARD_FUNCTIONS[name] as FunctionWriter),
    ]),
  ),
  "+": wideTagged(arithmetic["+"]),
  "-": wideTagged(arithmetic["-"]),
  "*": wideTagged(arithmetic["*"]),
  abs: wideTagged(arithmetic.abs),
  bin: wideTagged(
    binWriter(undefined, (value, context) =>
      value.type === "integer" ? wide(value, context) : value.sql,
    ),
  ),
  sum: (context) => {
    const value = context.args[0] as Compiled;
    if (value.type === "integer" && value.databaseType?.toUpperCase() === "UHUGEINT") {
      return context.unsupported(UNSIGNED_HUGE);
    }
    // DuckDB sums whole numbers as HUGEINTs.
    const summed: Compiled = { sql: sql`SUM(${value.sql})`, type: context.call.type };
    return value.type === "integer" ? { ...summed, databaseType: "HUGEINT" } : summed;
  },
  concat: (context) => ({
    sql: sql`CONCAT(${join(
      context.args.map((arg) => arg.sql),
      ", ",
    )})`,
    type: "string",
  }),
  median: (context) => ({ sql: sql`MEDIAN(${(context.args[0] as Compiled).sql})`, type: "float" }),
  percentile: (context) => ({
    sql: sql`QUANTILE_CONT(${(context.args[0] as Compiled).sql}, ${param(Number(context.call.options.p), "number")})`,
    type: "float",
  }),
  "to-number": (context) => {
    const value = context.args[0] as Compiled;
    if (value.type !== "string") return { sql: sql`CAST(${value.sql} AS DOUBLE)`, type: "float" };
    // Beyond the range of a double, TRY_CAST gives missing.
    return {
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN TRY_CAST(${value.sql} AS DOUBLE) END)`,
      type: "float",
    };
  },
  round: (context) => {
    // Exact numbers round halves away from zero. A double is first written
    // as the shortest decimal that reads back as it, which is how it shows,
    // and rounded as that decimal (as long as it fits DECIMAL(38, 18)).
    const [value] = context.args as [Compiled];
    const digits = raw(String(roundDigits(context)));
    if (value.type === "integer") {
      // In the wider type: a narrow column rounded up past its largest value.
      return wideTagged(() => ({
        sql: sql`ROUND(${wide(value, context)}, ${digits})`,
        type: context.call.type,
      }))(context);
    }
    if (value.type !== "float") {
      return { sql: sql`ROUND(${value.sql}, ${digits})`, type: context.call.type };
    }
    // The decimal must hold every digit of the text, or the cast rounds it
    // first and can carry it across the half (0.000000000049999999999 to
    // 18 places is 0.000000000050000000). A double's text has at most 17
    // significant digits: from 0.1 they end within 18 places; below, a
    // number that rounds to more than zero starts within `places + 1`
    // places and ends within 28, which 37 places hold.
    const places = roundDigits(context);
    const text = sql`CAST(${value.sql} AS VARCHAR)`;
    const half = raw(`5e${-places - 1}`);
    return {
      sql: sql`(CASE WHEN ABS(${value.sql}) < ${half} THEN CAST(0 AS DOUBLE) WHEN ABS(${value.sql}) < 0.1 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 37)), ${digits}) AS DOUBLE) WHEN ABS(${value.sql}) < 1e19 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 18)), ${digits}) AS DOUBLE) ELSE ROUND(${value.sql}, ${digits}) END)`,
      type: context.call.type,
    };
  },
  "approx-distinct": (context) => ({
    sql: sql`APPROX_COUNT_DISTINCT(${(context.args[0] as Compiled).sql})`,
    type: "integer",
  }),
  "to-text": (context) => ({
    sql: sql`CAST(${(context.args[0] as Compiled).sql} AS VARCHAR)`,
    type: "string",
  }),
};

/** A UUID's text, as DuckDB writes it. */
const UUID_TEXT = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";

/**
 * DuckDB's types offered as text that do not behave as text, read as
 * text: an `ENUM` sorts by its declaration, and a `UUID` neither compares
 * with text nor is taken by text functions. Equality compares the stored
 * column: text that names no value of an `ENUM` equals none, and text
 * that is not a UUID's is not converted.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  const text = sql`CAST(${column} AS VARCHAR)`;
  if (/^ENUM\(/i.test(databaseType)) {
    return { sql: text, column, key: databaseType, equals: (value) => sql`(${column} = ${value})` };
  }
  if (databaseType.toUpperCase() === "UUID") {
    const equals = (value: Sql) =>
      sql`(${column} = TRY_CAST(CASE WHEN regexp_full_match(${value}, ${raw(UUID_TEXT)}) THEN ${value} END AS UUID))`;
    return { sql: text, column, key: "UUID", equals };
  }
  return undefined;
}

export const duckdb: Dialect = {
  id: "duckdb",
  displayName: "DuckDB",
  maxParams: 65_535,
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  bind(index, value, type) {
    const placeholder = `$${index}`;
    switch (type) {
      case "text":
      case "zone":
        return { text: `CAST(${placeholder} AS VARCHAR)`, value };
      case "integer":
        return { text: `CAST(${placeholder} AS BIGINT)`, value };
      case "number":
        return { text: `CAST(${placeholder} AS DOUBLE)`, value };
      case "exact":
        return { text: `CAST(${placeholder} AS DECIMAL(38, ${scaleOf(value)}))`, value };
      case "boolean":
        return { text: `CAST(${placeholder} AS BOOLEAN)`, value };
      case "date":
        return { text: `CAST(${placeholder} AS DATE)`, value };
      case "local":
        return { text: `CAST(${placeholder} AS TIMESTAMP)`, value: spaced(String(value)) };
      case "instant":
        return {
          text: `CAST(${placeholder} AS TIMESTAMPTZ)`,
          value: new Date(value as number).toISOString(),
        };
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
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN CAST(SUBSTR(${column}, 1, 10) AS DATE) END)`,
              time: "date",
            };
          }
          // Cut to milliseconds first, the precision Novi carries.
          const cut = sql`REGEXP_REPLACE(${column}, ${quoted(PAST_MILLISECONDS)}, '\\1')`;
          const reading = fromLocal(sql`CAST(${cut} AS TIMESTAMP)`, context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN CAST(${cut} AS TIMESTAMPTZ) WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          return { sql: sql`TO_TIMESTAMP(${column})`, time: "instant" };
        case "epoch-ms":
          return { sql: sql`TO_TIMESTAMP(${column} / 1000.0)`, time: "instant" };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    toLocal: (instant, name) => sql`TIMEZONE(${zone(name)}, ${instant})`,
    fromLocal,
    shownLocal,
    dateToLocal: (date) => sql`CAST(${date} AS TIMESTAMP)`,
    localToDate: (local) => sql`CAST(${local} AS DATE)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return sql`DATE_TRUNC(${word(TRUNC_UNITS, unit)}, ${local})`;
      const back = sql`((DAYOFWEEK(${local}) + 7 - ${weekStart}) % 7)`;
      return sql`(DATE_TRUNC('day', ${local}) - TO_DAYS(CAST(${back} AS INTEGER)))`;
    },
    part: (local, part) => sql`CAST(${word(PARTS, part)}(${local}) AS INTEGER)`,
    addLocal: (local, amount, unit) =>
      sql`(${local} + ${raw(unit === "day" ? "TO_DAYS" : "TO_MONTHS")}(CAST(${amount} AS INTEGER)))`,
    addMinutes: (instant, minutes) => sql`(${instant} + TO_MINUTES(CAST(${minutes} AS INTEGER)))`,
    epochSeconds: (value) => sql`EPOCH(${value})`,
    now: () => raw("GET_CURRENT_TIMESTAMP()"),
    output: (value) => value,
  },
  orderKey: nullsLast,
  storedText,
  // NaN equals itself in DuckDB, so NULLIF finds it.
  finite: (value) =>
    sql`NULLIF(NULLIF(NULLIF(${value}, CAST('Infinity' AS DOUBLE)), CAST('-Infinity' AS DOUBLE)), CAST('NaN' AS DOUBLE))`,
  divide: (a, b) => sql`(CAST(${a} AS DOUBLE) / NULLIF(CAST(${b} AS DOUBLE), 0))`,
  intDivide: (a, b) => sql`(${a} // ${b})`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(duckdb, translateFold, text, needle, where, caseSensitive),
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(duckdb, value),
  limit: limitClause,
  mapError(error) {
    const message = String(errorField(error, "message") ?? "");
    if (/^INTERRUPT/i.test(message) || /interrupted/i.test(message))
      return engineError("query-cancelled", error);
    if (/^IO Error/i.test(message)) return engineError("datasource-unavailable", error);
    if (/^Out of Range Error/i.test(message)) return numberOverflow(error);
    return engineError("query-failed", error);
  },
  syntax: {
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: true,
    dollarQuotes: true,
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    placeholders: { question: true, dollarNumber: true, named: ["$"] },
  },
  defaultTemporalStorage: "local",
};
