import type { TimeUnit } from "@novi/core";
import { roundDigits, STANDARD_FUNCTIONS } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, FunctionWriter } from "../dialect.ts";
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
  plainOutput,
  quoted,
  quoteWith,
  translateFold,
} from "./common.ts";

/** PostgreSQL, and engines that speak its SQL. */

const zone = (name: string): Sql => param(name, "zone");

const PARTS: Record<ClockPart, string> = {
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

const TRUNC_UNITS: Record<Exclude<TimeUnit, "week">, string> = {
  minute: "'minute'",
  hour: "'hour'",
  day: "'day'",
  month: "'month'",
  quarter: "'quarter'",
  year: "'year'",
};

/** A wall-clock time in `name` as an instant, by the rule of `TimeDialect.fromLocal`. */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return sql`(${local} AT TIME ZONE 'UTC')`;
  // PostgreSQL reads a reading the zone shows twice (when clocks go back) as
  // the second instant; an hour earlier is unambiguous, and an hour after
  // that is the first.
  return sql`LEAST((${local} AT TIME ZONE ${zone(name)}), ((${local} - INTERVAL '1 hour') AT TIME ZONE ${zone(name)}) + INTERVAL '1 hour')`;
}

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  concat: (context) => ({
    sql: sql`CONCAT(${join(
      context.args.map((arg) => arg.sql),
      ", ",
    )})`,
    type: "string",
  }),
  length: (context) => ({
    sql: sql`CHAR_LENGTH(${(context.args[0] as Compiled).sql})`,
    type: "integer",
  }),
  round: (context) => {
    // Through numeric, which rounds halves away from zero (double precision
    // rounds them to even). A double is first written as the shortest
    // decimal that reads back as it, which is how it shows.
    const [value] = context.args as [Compiled];
    const number =
      value.type === "float"
        ? sql`CAST(CAST(${value.sql} AS text) AS numeric)`
        : sql`CAST(${value.sql} AS numeric)`;
    return {
      sql: sql`ROUND(${number}, ${raw(String(roundDigits(context)))})`,
      type: context.call.type,
    };
  },
  median: (context) => ({
    sql: sql`PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${(context.args[0] as Compiled).sql})`,
    type: "float",
  }),
  percentile: (context) => ({
    sql: sql`PERCENTILE_CONT(${param(Number(context.call.options.p), "number")}) WITHIN GROUP (ORDER BY ${(context.args[0] as Compiled).sql})`,
    type: "float",
  }),
  "to-number": (context) => {
    const value = context.args[0] as Compiled;
    if (value.type !== "string")
      return { sql: sql`CAST(${value.sql} AS double precision)`, type: "float" };
    // Through numeric, which reads any number of the grammar; beyond the
    // range of a double it is missing, and below its smallest it is zero.
    const exact = sql`CAST(${value.sql} AS numeric)`;
    return {
      sql: sql`(CASE WHEN ${value.sql} ~ ${quoted(NUMBER_GRAMMAR)} THEN (CASE WHEN ABS(${exact}) > 1.7976931348623157e308 THEN NULL WHEN ABS(${exact}) < 2.4703282292062328e-324 THEN CAST(0 AS double precision) ELSE CAST(${exact} AS double precision) END) END)`,
      type: "float",
    };
  },
  "to-text": (context) => ({
    sql: sql`CAST(${(context.args[0] as Compiled).sql} AS text)`,
    type: "string",
  }),
};

export const postgres: Dialect = {
  id: "postgres",
  displayName: "PostgreSQL",
  maxParams: 65_535,
  // A subquery with an OFFSET is never pulled up into the query around it.
  fence: "OFFSET 0",
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  bind(index, value, type) {
    const placeholder = `$${index}`;
    switch (type) {
      case "text":
      case "zone":
        return { text: `CAST(${placeholder} AS text)`, value };
      case "integer":
        return { text: `CAST(${placeholder} AS bigint)`, value };
      case "number":
      case "exact":
        return { text: `CAST(${placeholder} AS numeric)`, value };
      case "boolean":
        return { text: `CAST(${placeholder} AS boolean)`, value };
      case "date":
        return { text: `CAST(${placeholder} AS date)`, value };
      case "local":
        return { text: `CAST(${placeholder} AS timestamp)`, value };
      case "instant":
        return {
          text: `CAST(${placeholder} AS timestamptz)`,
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
          const local = sql`(${column} ~ ${quoted(ISO_LOCAL)})`;
          const zoned = sql`(${column} ~ ${quoted(ISO_ZONED)})`;
          if (context.type === "date") {
            return {
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN CAST(SUBSTR(${column}, 1, 10) AS date) END)`,
              time: "date",
            };
          }
          const reading = fromLocal(sql`CAST(${column} AS timestamp)`, context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN CAST(${column} AS timestamptz) WHEN ${local} THEN ${reading} END)`,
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
    toLocal: (instant, name) => sql`(${instant} AT TIME ZONE ${zone(name)})`,
    fromLocal,
    dateToLocal: (date) => sql`CAST(${date} AS timestamp)`,
    localToDate: (local) => sql`CAST(${local} AS date)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return sql`DATE_TRUNC(${word(TRUNC_UNITS, unit)}, ${local})`;
      const back = sql`((CAST(EXTRACT(DOW FROM ${local}) AS integer) + 7 - ${weekStart}) % 7)`;
      return sql`(DATE_TRUNC('day', ${local}) - MAKE_INTERVAL(days => CAST(${back} AS integer)))`;
    },
    part: (local, part) =>
      part === "second"
        ? sql`CAST(FLOOR(EXTRACT(SECOND FROM ${local})) AS integer)`
        : sql`CAST(EXTRACT(${word(PARTS, part)} FROM ${local}) AS integer)`,
    addLocal: (local, amount, unit) =>
      sql`(${local} + MAKE_INTERVAL(${raw(unit === "hour" ? "hours" : unit === "day" ? "days" : "months")} => CAST(${amount} AS integer)))`,
    addMinutes: (instant, minutes) =>
      sql`(${instant} + MAKE_INTERVAL(mins => CAST(${minutes} AS integer)))`,
    epochSeconds: (value) => sql`EXTRACT(EPOCH FROM ${value})`,
    now: () => raw("CURRENT_TIMESTAMP"),
    output: (value) => value,
  },
  orderKey: nullsLast,
  divide: (a, b) =>
    sql`(CAST(${a} AS double precision) / NULLIF(CAST(${b} AS double precision), 0))`,
  intDivide: (a, b) => sql`DIV(${a}, ${b})`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS integer)`,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(postgres, translateFold, text, needle, where, caseSensitive),
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(postgres, value),
  limit: limitClause,
  mapError(error) {
    const state = String(errorField(error, "code") ?? "");
    const message = String(errorField(error, "message") ?? "");
    const details = state === "" ? undefined : { sqlstate: state };
    if (state === "57014") {
      return engineError(
        /timeout/i.test(message) ? "query-timeout" : "query-cancelled",
        error,
        details,
      );
    }
    if (
      state.startsWith("08") ||
      state.startsWith("28") ||
      state === "57P01" ||
      state === "57P03"
    ) {
      return engineError("datasource-unavailable", error, details);
    }
    return engineError("query-failed", error, details);
  },
  syntax: {
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: true,
    dollarQuotes: true,
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    placeholders: { question: false, dollarNumber: true, named: [] },
  },
  defaultTemporalStorage: "instant",
};
