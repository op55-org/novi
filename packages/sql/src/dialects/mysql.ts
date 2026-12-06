import { formatLocal } from "@novi/core";
import { roundDigits, STANDARD_FUNCTIONS, without } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, FunctionWriter, StoredText } from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  engineError,
  errorField,
  FOLD_FROM,
  FOLD_KEEP,
  FOLD_TO,
  guardedDivide,
  ISO_LOCAL,
  ISO_ZONED,
  likeMatch,
  limitClause,
  NUMBER_GRAMMAR,
  numberOverflow,
  PAST_MILLISECONDS,
  plainOutput,
  quoted,
  quoteWith,
  scaleOf,
  spaced,
} from "./common.ts";

/**
 * MySQL 8.0.17 and later, and MariaDB. Sessions run in UTC, so instants are
 * `DATETIME`s in UTC; named zones need the server's time zone tables
 * (`CONVERT_TZ` returns missing values without them, which the driver's
 * connection test checks). Instants reach the driver as ISO text with `Z`,
 * so they cannot be mistaken for wall-clock times.
 *
 * Written from MySQL's documentation; no MySQL server has run it yet.
 *
 * Equality, grouping, and distinct counts of text follow the database's
 * collation, which Novi does not override. Matching text ignoring case is
 * done on folded text compared byte for byte (`utf8mb4_bin`), so it does not
 * depend on the collation.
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

/** Whether text matches a pattern, with case (MySQL's `REGEXP` follows the collation otherwise). */
const matches = (text: Sql, pattern: string): Sql =>
  sql`REGEXP_LIKE(${text}, ${quoted(pattern)}, 'c')`;

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`, for a change of any size, found with
 * conversions from UTC alone (MySQL does not document what `CONVERT_TZ`
 * from a zone gives at a change): the reading read with the offset a day
 * before (`earlier`) and a day after (`later`). The first of them that
 * shows the reading again is the instant; a reading neither shows is one
 * the zone skips, read with the offset before.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const { earlier, later } = readWithOffsets(local, name);
  const shows = (instant: Sql) => sql`CONVERT_TZ(${instant}, '+00:00', ${zone(name)}) = ${local}`;
  return sql`(CASE WHEN ${shows(earlier)} THEN ${earlier} WHEN ${shows(later)} THEN ${later} ELSE ${earlier} END)`;
}

/** `local` read with the offset a day before (`earlier`) and a day after (`later`), as `fromLocal` says. */
function readWithOffsets(local: Sql, name: string): { earlier: Sql; later: Sql } {
  const at = zone(name);
  const read = (offsetAt: Sql) => {
    const seconds = sql`TIMESTAMPDIFF(MICROSECOND, ${offsetAt}, CONVERT_TZ(${offsetAt}, '+00:00', ${at}))`;
    return sql`(${local} - INTERVAL ${seconds} MICROSECOND)`;
  };
  return {
    earlier: read(sql`(${local} - INTERVAL 1 DAY)`),
    later: read(sql`(${local} + INTERVAL 1 DAY)`),
  };
}

/**
 * `TimeDialect.shownLocal`, with conversions from UTC alone, as
 * `fromLocal`. A reading `later` shows is one the zone shows (its second
 * instant when it shows it twice). Any other is one it skips, or one in
 * the day before a change, where `later` has the offset after the change;
 * `earlier` has the offset before, so it shows the reading in the second
 * case and the reading past the change in the first.
 */
function shownLocal(local: Sql, name: string): Sql {
  const { earlier, later } = readWithOffsets(local, name);
  const at = zone(name);
  return sql`(CASE WHEN CONVERT_TZ(${later}, '+00:00', ${at}) = ${local} THEN ${local} ELSE CONVERT_TZ(${earlier}, '+00:00', ${at}) END)`;
}

/**
 * Unicode simple case folding (see `FOLD_FROM`): `LOWER` with the letters it
 * does not fold replaced around it. MySQL has no `TRANSLATE`.
 */
function fold(text: Sql): Sql {
  let folded = sql`REPLACE(${text}, ${quoted(FOLD_KEEP.from)}, ${quoted(FOLD_KEEP.to)})`;
  folded = sql`LOWER(${folded})`;
  const from = [...FOLD_FROM];
  const to = [...FOLD_TO];
  from.forEach((char, index) => {
    folded = sql`REPLACE(${folded}, ${quoted(char)}, ${quoted(to[index] as string)})`;
  });
  return sql`(${folded} COLLATE utf8mb4_bin)`;
}

/** An ISO offset (`Z`, `+05`, `+0530`, `+05:30`) at the end of text, as `CONVERT_TZ` takes it (`+05:30`). */
function isoOffset(text: Sql): Sql {
  const offset = sql`REPLACE(REGEXP_SUBSTR(${text}, '(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$', 1, 1, 'c'), ':', '')`;
  return sql`(CASE WHEN UPPER(RIGHT(${text}, 1)) = 'Z' THEN '+00:00' ELSE CONCAT(SUBSTR(${offset}, 1, 3), ':', IF(LENGTH(${offset}) = 5, SUBSTR(${offset}, 4, 2), '00')) END)`;
}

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
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN CAST(${value.sql} AS DOUBLE) END)`,
      type: "float",
    };
  },
  round: (context) => {
    // Exact values round halves away from zero; approximate ones round as
    // the C library does (to even, on most systems), so a double is first
    // written as text and read as an exact value.
    const [value] = context.args as [Compiled];
    const digits = raw(String(roundDigits(context)));
    const number =
      value.type === "float" ? sql`CAST(CAST(${value.sql} AS CHAR) AS DECIMAL(65, 30))` : value.sql;
    return { sql: sql`ROUND(${number}, ${digits})`, type: context.call.type };
  },
  "to-text": (context) => ({
    sql: sql`CAST(${(context.args[0] as Compiled).sql} AS CHAR)`,
    type: "string",
  }),
};

/**
 * An `ENUM` or `SET` read as text: an `ENUM` sorts by its index and a
 * `SET` by its bits. Equality compares a stored `ENUM`; text that names no
 * value equals none.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  const kind = /^(enum|set)\(/i.exec(databaseType)?.[1]?.toLowerCase();
  if (kind === undefined) return undefined;
  const text = sql`CAST(${column} AS CHAR)`;
  if (kind === "set") return { sql: text, column };
  return { sql: text, column, key: databaseType, equals: (value) => sql`(${column} = ${value})` };
}

export const mysql: Dialect = {
  id: "mysql",
  displayName: "MySQL",
  maxParams: 65_535,
  // A derived table with a LIMIT is never merged into the query around it.
  fence: "LIMIT 18446744073709551615",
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
      case "exact":
        // A DECIMAL holds 30 digits after the point; a cast to it rounds the rest.
        if (scaleOf(value) > 30) {
          throw numberOutOfRange("MySQL", String(value), "at most 30 digits after the point");
        }
        return { text: `CAST(? AS DECIMAL(65, ${scaleOf(value)}))`, value };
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
              sql: sql`(CASE WHEN ${local} OR ${zoned} THEN CAST(LEFT(${column}, 10) AS DATE) END)`,
              time: "date",
            };
          }
          // Cut to milliseconds first: MySQL's cast rounds the fraction it cannot hold.
          const cut = sql`REGEXP_REPLACE(${column}, ${quoted(PAST_MILLISECONDS)}, '$1', 1, 0, 'c')`;
          const written = sql`REGEXP_REPLACE(${cut}, '(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$', '', 1, 1, 'c')`;
          const instant = sql`CONVERT_TZ(${datetime(written)}, ${isoOffset(column)}, '+00:00')`;
          const reading = fromLocal(datetime(cut), context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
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
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    toLocal: (instant, name) =>
      name === "UTC" ? instant : sql`CONVERT_TZ(${instant}, '+00:00', ${zone(name)})`,
    fromLocal,
    shownLocal,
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
  storedText,
  // Exact operands would divide with a limited scale (`div_precision_increment`).
  divide: (a, b) => guardedDivide(sql`CAST(${a} AS DOUBLE)`, sql`CAST(${b} AS DOUBLE)`),
  intDivide: (a, b) => sql`(${a} DIV ${b})`,
  truncate: (value) => sql`TRUNCATE(${value}, 0)`,
  toInteger: (value) => sql`CAST(${value} AS SIGNED)`,
  textMatch: (text, needle, where, caseSensitive) =>
    caseSensitive
      ? likeMatch(mysql, fold, sql`CAST(${text} AS BINARY)`, needle, where, true)
      : likeMatch(mysql, fold, text, needle, where, false),
  joinText: (parts) => sql`CONCAT(${join(parts, ", ")})`,
  output: (value) => plainOutput(mysql, value),
  limit: limitClause,
  mapError(error) {
    const errno = Number(errorField(error, "errno") ?? Number.NaN);
    const details = Number.isNaN(errno) ? undefined : { errno: String(errno) };
    if (errno === 3024) return engineError("query-timeout", error, details);
    if (errno === 1317) return engineError("query-cancelled", error, details);
    // ER_DATA_OUT_OF_RANGE: a BIGINT or DOUBLE value past its range.
    if (errno === 1690) return numberOverflow(error, details);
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
