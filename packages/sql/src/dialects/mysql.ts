import { formatLocal } from "@novi/core";
import { STANDARD_FUNCTIONS, without } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, FunctionWriter } from "../dialect.ts";
import { join, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  engineError,
  errorField,
  likeMatch,
  limitClause,
  plainOutput,
  quoteWith,
  spaced,
} from "./common.ts";

/**
 * MySQL and MariaDB. Sessions run in UTC, so instants are `DATETIME`s in
 * UTC; named zones need the server's time zone tables (`CONVERT_TZ` returns
 * missing values without them). Instants reach the driver as ISO text with
 * `Z`, so they cannot be mistaken for wall-clock times.
 */

const zone = (name: string): Sql => param(name, "zone");
const datetime = (value: Sql): Sql => sql`CAST(${value} AS DATETIME(6))`;
const EPOCH = raw("CAST('1970-01-01 00:00:00' AS DATETIME(6))");

const PARTS: Record<Exclude<ClockPart, "dow">, string> = {
  year: "YEAR",
  quarter: "QUARTER",
  month: "MONTH",
  day: "DAY",
  hour: "HOUR",
  minute: "MINUTE",
  second: "SECOND",
  doy: "DAYOFYEAR",
};

const TRUNC_FORMATS: Record<"minute" | "hour" | "month", string> = {
  minute: "'%Y-%m-%d %H:%i:00'",
  hour: "'%Y-%m-%d %H:00:00'",
  month: "'%Y-%m-01'",
};

/** Text a number can be read from: optional sign, digits with an optional point, an optional exponent. */
const NUMBER_PATTERN =
  "'^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$'";

const functions: Record<string, FunctionWriter> = {
  ...without(STANDARD_FUNCTIONS),
  concat: (context) => ({
    sql: sql`CONCAT(${join(
      context.args.map((arg) => sql`COALESCE(${arg.sql}, '')`),
      ", ",
    )})`,
    type: "string",
  }),
  length: (context) => ({
    sql: sql`CHAR_LENGTH(${(context.args[0] as Compiled).sql})`,
    type: "integer",
  }),
  "to-number": (context) => {
    const value = context.args[0] as Compiled;
    if (value.type !== "string") return { sql: sql`CAST(${value.sql} AS DOUBLE)`, type: "float" };
    return {
      sql: sql`(CASE WHEN ${value.sql} REGEXP ${raw(NUMBER_PATTERN)} THEN CAST(${value.sql} AS DOUBLE) END)`,
      type: "float",
    };
  },
  "to-text": (context) => ({
    sql: sql`CAST(${(context.args[0] as Compiled).sql} AS CHAR)`,
    type: "string",
  }),
};

export const mysql: Dialect = {
  id: "mysql",
  displayName: "MySQL",
  maxParams: 65_535,
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right"]),
  functions,
  quoteIdentifier: quoteWith("`"),
  bind(_index, value, type) {
    switch (type) {
      case "boolean":
        return { text: "?", value: value === true ? 1 : value === false ? 0 : value };
      case "date":
        return { text: "CAST(? AS DATE)", value };
      case "local":
        return { text: "CAST(? AS DATETIME(6))", value: spaced(String(value)) };
      case "instant":
        return {
          text: "CAST(? AS DATETIME(6))",
          value: spaced(formatLocal(value as number, "UTC")),
        };
      default:
        return { text: "?", value };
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
          return { sql: datetime(column), time: "source-local" };
        case "epoch-seconds":
          return {
            sql: sql`TIMESTAMPADD(MICROSECOND, ROUND(${column} * 1000000), ${EPOCH})`,
            time: "instant",
          };
        case "epoch-ms":
          return {
            sql: sql`TIMESTAMPADD(MICROSECOND, ROUND(${column} * 1000), ${EPOCH})`,
            time: "instant",
          };
      }
    },
    toLocal: (instant, name) =>
      name === "UTC" ? instant : sql`CONVERT_TZ(${instant}, '+00:00', ${zone(name)})`,
    // A wall-clock time the zone shows twice is the first of the two instants
    // (see the PostgreSQL dialect).
    fromLocal: (local, name) =>
      name === "UTC"
        ? local
        : sql`LEAST(CONVERT_TZ(${local}, ${zone(name)}, '+00:00'), CONVERT_TZ(${local} - INTERVAL 1 HOUR, ${zone(name)}, '+00:00') + INTERVAL 1 HOUR)`,
    dateToLocal: (date) => datetime(date),
    localToDate: (local) => sql`DATE(${local})`,
    truncate(local, unit, weekStart) {
      switch (unit) {
        case "day":
          return datetime(sql`DATE(${local})`);
        case "week":
          return datetime(
            sql`DATE_SUB(DATE(${local}), INTERVAL MOD(DAYOFWEEK(${local}) - 1 + 7 - ${weekStart}, 7) DAY)`,
          );
        case "quarter":
          return datetime(
            sql`MAKEDATE(YEAR(${local}), 1) + INTERVAL (QUARTER(${local}) - 1) QUARTER`,
          );
        case "year":
          return datetime(sql`MAKEDATE(YEAR(${local}), 1)`);
        default:
          return datetime(
            sql`DATE_FORMAT(${local}, ${word(TRUNC_FORMATS, unit as keyof typeof TRUNC_FORMATS)})`,
          );
      }
    },
    part: (local, part) =>
      part === "dow" ? sql`(DAYOFWEEK(${local}) - 1)` : sql`${word(PARTS, part)}(${local})`,
    addLocal: (local, amount, unit) =>
      sql`DATE_ADD(${local}, INTERVAL ${amount} ${raw(unit === "day" ? "DAY" : "MONTH")})`,
    addMinutes: (instant, minutes) => sql`DATE_ADD(${instant}, INTERVAL ${minutes} MINUTE)`,
    epochSeconds: (value) => sql`(TIMESTAMPDIFF(MICROSECOND, ${EPOCH}, ${value}) / 1000000)`,
    now: () => raw("UTC_TIMESTAMP(6)"),
    output: (value, time) =>
      time === "instant" ? sql`DATE_FORMAT(${value}, '%Y-%m-%dT%H:%i:%s.%fZ')` : value,
  },
  orderKey: (value, direction) =>
    sql`(${value} IS NULL), ${value} ${raw(direction === "asc" ? "ASC" : "DESC")}`,
  divide: (a, b) => sql`(${a} / NULLIF(${b}, 0))`,
  intDivide: (a, b) => sql`(${a} DIV ${b})`,
  truncate: (value) => sql`TRUNCATE(${value}, 0)`,
  toInteger: (value) => sql`CAST(${value} AS SIGNED)`,
  textMatch: (text, needle, where, caseSensitive) =>
    caseSensitive
      ? likeMatch(mysql, false, sql`CAST(${text} AS BINARY)`, needle, where, true)
      : likeMatch(mysql, false, text, needle, where, false),
  joinText: (parts) => sql`CONCAT(${join(parts, ", ")})`,
  output: (value) => plainOutput(mysql, value),
  limit: limitClause,
  mapError(error) {
    const errno = Number(errorField(error, "errno") ?? Number.NaN);
    const details = Number.isNaN(errno) ? undefined : { errno: String(errno) };
    if (errno === 3024) return engineError("query-timeout", error, details);
    if (errno === 1317) return engineError("query-cancelled", error, details);
    if ([1040, 1045, 1049, 2002, 2003, 2005, 2006, 2013].includes(errno)) {
      return engineError("datasource-unavailable", error, details);
    }
    return engineError("query-failed", error, details);
  },
  syntax: {
    strings: [
      { quote: "'", backslash: true },
      { quote: '"', backslash: true },
    ],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ["`"],
    dashCommentNeedsSpace: true,
    hashComments: true,
    nestedBlockComments: false,
    placeholders: { question: true, dollarNumber: false, named: [] },
  },
  defaultTemporalStorage: "local",
};
