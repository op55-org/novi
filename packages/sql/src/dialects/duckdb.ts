import type { TimeUnit } from "@novi/core";
import { STANDARD_FUNCTIONS } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, FunctionWriter } from "../dialect.ts";
import { join, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  engineError,
  errorField,
  likeMatch,
  limitClause,
  nullsLast,
  plainOutput,
  quoteWith,
  spaced,
} from "./common.ts";

/** DuckDB, with its ICU time zones. */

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

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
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
  "to-number": (context) => ({
    sql: sql`TRY_CAST(${(context.args[0] as Compiled).sql} AS DOUBLE)`,
    type: "float",
  }),
  "to-text": (context) => ({
    sql: sql`CAST(${(context.args[0] as Compiled).sql} AS VARCHAR)`,
    type: "string",
  }),
};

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
    read(column, storage) {
      switch (storage) {
        case "instant":
          return { sql: column, time: "instant" };
        case "local":
          return { sql: column, time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text":
          return { sql: sql`TRY_CAST(${column} AS TIMESTAMP)`, time: "source-local" };
        case "epoch-seconds":
          return { sql: sql`TO_TIMESTAMP(${column})`, time: "instant" };
        case "epoch-ms":
          return { sql: sql`TO_TIMESTAMP(${column} / 1000.0)`, time: "instant" };
      }
    },
    toLocal: (instant, name) => sql`TIMEZONE(${zone(name)}, ${instant})`,
    // A wall-clock time the zone shows twice (when clocks go back) is the
    // first of the two instants, as in `zonedToEpoch`: ICU picks the second,
    // but an hour earlier is unambiguous, and an hour after that is the first.
    fromLocal: (local, name) =>
      sql`LEAST(TIMEZONE(${zone(name)}, ${local}), TIMEZONE(${zone(name)}, ${local} - INTERVAL 1 HOUR) + INTERVAL 1 HOUR)`,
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
  divide: (a, b) => sql`(CAST(${a} AS DOUBLE) / NULLIF(CAST(${b} AS DOUBLE), 0))`,
  intDivide: (a, b) => sql`(${a} // ${b})`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(duckdb, true, text, needle, where, caseSensitive),
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(duckdb, value),
  limit: limitClause,
  mapError(error) {
    const message = String(errorField(error, "message") ?? "");
    if (/^INTERRUPT/i.test(message) || /interrupted/i.test(message))
      return engineError("query-cancelled", error);
    if (/^IO Error/i.test(message)) return engineError("datasource-unavailable", error);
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
