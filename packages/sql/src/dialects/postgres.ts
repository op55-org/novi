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

/** Text a number can be read from: optional sign, digits with an optional point, an optional exponent. */
const NUMBER_PATTERN =
  "'^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$'";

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
    // Through numeric, which rounds halves away from zero (double precision rounds them to even).
    const [value, digits] = context.args as [Compiled, Compiled | undefined];
    const number = sql`CAST(${value.sql} AS numeric)`;
    return {
      sql: digits ? sql`ROUND(${number}, CAST(${digits.sql} AS integer))` : sql`ROUND(${number})`,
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
    return {
      sql: sql`(CASE WHEN ${value.sql} ~ ${raw(NUMBER_PATTERN)} THEN CAST(${value.sql} AS double precision) END)`,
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
    read(column, storage) {
      switch (storage) {
        case "instant":
          return { sql: column, time: "instant" };
        case "local":
          return { sql: column, time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text":
          return { sql: sql`CAST(${column} AS timestamp)`, time: "source-local" };
        case "epoch-seconds":
          return { sql: sql`TO_TIMESTAMP(${column})`, time: "instant" };
        case "epoch-ms":
          return { sql: sql`TO_TIMESTAMP(${column} / 1000.0)`, time: "instant" };
      }
    },
    toLocal: (instant, name) => sql`(${instant} AT TIME ZONE ${zone(name)})`,
    // A wall-clock time the zone shows twice (when clocks go back) is the
    // first of the two instants, as in `zonedToEpoch`: PostgreSQL picks the
    // second, but an hour earlier is unambiguous, and an hour after that is
    // the first.
    fromLocal: (local, name) =>
      sql`LEAST((${local} AT TIME ZONE ${zone(name)}), ((${local} - INTERVAL '1 hour') AT TIME ZONE ${zone(name)}) + INTERVAL '1 hour')`,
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
      sql`(${local} + MAKE_INTERVAL(${raw(unit === "day" ? "days" : "months")} => CAST(${amount} AS integer)))`,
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
    likeMatch(postgres, true, text, needle, where, caseSensitive),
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
