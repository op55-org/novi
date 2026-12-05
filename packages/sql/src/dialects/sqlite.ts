import type { TimeUnit } from "@novi/core";
import { formatLocal, parseTime } from "@novi/core";
import { likePattern, STANDARD_FUNCTIONS, without } from "../compile/functions.ts";
import type { ClockPart, Compiled, Dialect, FunctionWriter } from "../dialect.ts";
import { join, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  engineError,
  errorField,
  limitClause,
  nullsLast,
  plainOutput,
  quoteWith,
  spaced,
} from "./common.ts";

/**
 * SQLite. It has no time zones, so instants are epoch milliseconds and
 * wall-clock times are text (`YYYY-MM-DD HH:MM:SS.sss`). In UTC everything is
 * done with SQLite's own date functions; in another zone two functions
 * converting between instants and wall-clock times must be registered on the
 * connection (see `SQLITE_ZONE_FUNCTIONS`).
 */

/** The text form of wall-clock times, which sorts as it reads. */
const CLOCK = "'%Y-%m-%d %H:%M:%f'";

const clock = (value: Sql, ...modifiers: Sql[]): Sql =>
  sql`STRFTIME(${raw(CLOCK)}, ${join([value, ...modifiers], ", ")})`;

const integer = (value: Sql): Sql => sql`CAST(${value} AS INTEGER)`;

const PARTS: Record<ClockPart, string> = {
  year: "'%Y'",
  quarter: "'%m'",
  month: "'%m'",
  day: "'%d'",
  hour: "'%H'",
  minute: "'%M'",
  second: "'%S'",
  dow: "'%w'",
  doy: "'%j'",
};

const TRUNC_FORMATS: Record<Exclude<TimeUnit, "week" | "quarter">, string> = {
  minute: "'%Y-%m-%d %H:%M:00.000'",
  hour: "'%Y-%m-%d %H:00:00.000'",
  day: "'%Y-%m-%d 00:00:00.000'",
  month: "'%Y-%m-01 00:00:00.000'",
  year: "'%Y-01-01 00:00:00.000'",
};

const milliseconds = (seconds: Sql): Sql => sql`CAST(ROUND(${seconds} * 1000) AS INTEGER)`;

/**
 * Functions the SQLite connection needs when a report or source zone is not
 * UTC, as plain functions of their arguments. A driver registers them with
 * `database.function(name, { deterministic: true }, fn)`.
 *
 * - `novi_to_zone(epochMs, zone)`: the wall-clock time in `zone`, as `YYYY-MM-DD HH:MM:SS.sss`.
 * - `novi_from_zone(text, zone)`: the instant (epoch milliseconds) at which
 *   `zone`'s clock reads `text`; text with an offset is read as that instant.
 */
export const SQLITE_ZONE_FUNCTIONS = {
  novi_to_zone(epochMs: unknown, zone: unknown): string | null {
    if (typeof epochMs !== "number" && typeof epochMs !== "bigint") return null;
    if (typeof zone !== "string") return null;
    return spaced(formatLocal(Number(epochMs), zone));
  },
  novi_from_zone(text: unknown, zone: unknown): number | null {
    if (typeof text !== "string" || typeof zone !== "string") return null;
    return parseTime(text, zone);
  },
} as const;

const functions: Record<string, FunctionWriter> = {
  ...without(STANDARD_FUNCTIONS, "stddev", "variance"),
  concat: (context) => ({
    sql: sql`(${join(
      context.args.map((arg) => sql`COALESCE(${arg.sql}, '')`),
      " || ",
    )})`,
    type: "string",
  }),
  "to-number": (context) => {
    const value = (context.args[0] as Compiled).sql;
    const trimmed = sql`TRIM(${value})`;
    return {
      sql: sql`(CASE WHEN TYPEOF(${value}) IN ('integer', 'real') THEN ${value} WHEN JSON_VALID(${trimmed}) THEN (CASE WHEN JSON_TYPE(${trimmed}) IN ('integer', 'real') THEN CAST(${trimmed} AS REAL) END) END)`,
      type: "float",
    };
  },
};

export const sqlite: Dialect = {
  id: "sqlite",
  displayName: "SQLite",
  maxParams: 32_766,
  maxInList: 32_766,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  bind(_index, value, type) {
    switch (type) {
      case "boolean":
        return { text: "?", value: value === true ? 1 : value === false ? 0 : value };
      case "local":
        return { text: "?", value: spaced(String(value)) };
      default:
        return { text: "?", value };
    }
  },
  time: {
    read(column, storage) {
      switch (storage) {
        case "instant":
          return { sql: milliseconds(sql`UNIXEPOCH(${column}, 'subsec')`), time: "instant" };
        case "local":
        case "iso-text":
          return { sql: clock(column), time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "epoch-seconds":
          return { sql: sql`(${column} * 1000)`, time: "instant" };
        case "epoch-ms":
          return { sql: column, time: "instant" };
      }
    },
    toLocal: (instant, zone) =>
      zone === "UTC"
        ? clock(sql`${instant} / 1000.0`, raw("'unixepoch'"))
        : sql`NOVI_TO_ZONE(${instant}, ${param(zone, "zone")})`,
    fromLocal: (local, zone) =>
      zone === "UTC"
        ? milliseconds(sql`UNIXEPOCH(${local}, 'subsec')`)
        : sql`NOVI_FROM_ZONE(${local}, ${param(zone, "zone")})`,
    dateToLocal: (date) => clock(date),
    localToDate: (local) => sql`DATE(${local})`,
    truncate(local, unit, weekStart) {
      if (unit === "quarter") {
        const month = integer(sql`STRFTIME('%m', ${local})`);
        return sql`PRINTF('%04d-%02d-01 00:00:00.000', ${integer(sql`STRFTIME('%Y', ${local})`)}, ((${month} - 1) / 3) * 3 + 1)`;
      }
      if (unit === "week") {
        const back = sql`((${integer(sql`STRFTIME('%w', ${local})`)} + 7 - ${weekStart}) % 7)`;
        return sql`STRFTIME('%Y-%m-%d 00:00:00.000', ${local}, PRINTF('-%d days', ${back}))`;
      }
      return sql`STRFTIME(${word(TRUNC_FORMATS, unit)}, ${local})`;
    },
    part: (local, part) => {
      const value = integer(sql`STRFTIME(${word(PARTS, part)}, ${local})`);
      return part === "quarter" ? sql`((${value} + 2) / 3)` : value;
    },
    addLocal: (local, amount, unit) =>
      unit === "day"
        ? clock(local, sql`PRINTF('%+d days', ${amount})`)
        : clock(local, sql`PRINTF('%+d months', ${amount})`, raw("'floor'")),
    addMinutes: (instant, minutes) => sql`(${instant} + ${minutes} * 60000)`,
    epochSeconds: (value, kind) =>
      kind === "instant" ? sql`(${value} / 1000.0)` : sql`UNIXEPOCH(${value}, 'subsec')`,
    now: () => milliseconds(raw("UNIXEPOCH('now', 'subsec')")),
    output: (value) => value,
  },
  orderKey: nullsLast,
  divide: (a, b) => sql`(CAST(${a} AS REAL) / NULLIF(${b}, 0))`,
  intDivide: (a, b) => sql`(CAST(${a} AS INTEGER) / CAST(${b} AS INTEGER))`,
  truncate: (value) => sql`CAST(${value} AS INTEGER)`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch(text, needle, where, caseSensitive) {
    if (!caseSensitive) return sql`(${text} LIKE ${likePattern(needle, where, sqlite)} ESCAPE '!')`;
    // LIKE ignores case in SQLite; match exact text instead.
    const value = needle.sql;
    switch (where) {
      case "contains":
        return sql`(INSTR(${text}, ${value}) > 0)`;
      case "starts":
        return sql`(SUBSTR(${text}, 1, LENGTH(${value})) = ${value})`;
      case "ends":
        return sql`(LENGTH(${text}) >= LENGTH(${value}) AND SUBSTR(${text}, LENGTH(${text}) - LENGTH(${value}) + 1) = ${value})`;
    }
  },
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(sqlite, value),
  limit: limitClause,
  mapError(error) {
    const code = Number(errorField(error, "errcode") ?? Number.NaN);
    // The primary result code is the low byte of an extended one.
    switch (code & 0xff) {
      case 9:
        return engineError("query-cancelled", error);
      case 5:
      case 6:
      case 14:
      case 26:
        return engineError("datasource-unavailable", error);
      default:
        return engineError("query-failed", error);
    }
  },
  syntax: {
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ['"', "`", "["],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    placeholders: { question: true, dollarNumber: false, named: [":", "@", "$"] },
  },
  defaultTemporalStorage: "iso-text",
};
