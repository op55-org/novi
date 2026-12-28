import { formatLocal, type NativeSyntax, NoviError, readableCalendar } from "@novi/core";
import {
  binWriter,
  roundDigits,
  roundShown,
  STANDARD_FUNCTIONS,
  widenedArithmetic,
  without,
} from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredRead,
  StoredText,
} from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  dateTrunc,
  divisionOperands,
  engineError,
  errorField,
  finiteRead,
  fitsInt64,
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
  quotientOf,
  spaced,
  translateFold,
} from "./common.ts";

/**
 * What Trino and the services built on it share: the SQL Trino documents,
 * built into a dialect from what each product does its own way
 * (`TrinoProduct`). Each product is an engine of its own
 * (`dialects/trino.ts`, `dialects/athena.ts`).
 *
 * Statements bind `?` in order, each inside a cast to its type; the driver
 * gives the values as constants beside the statement (`EXECUTE IMMEDIATE …
 * USING`, Athena's execution parameters), never in its text. Sessions run in
 * UTC, which the driver sees to, so Trino converts a `timestamp` to a
 * `timestamp with time zone` without moving the instant:
 *
 * | Kind | Trino value |
 * | --- | --- |
 * | `instant` | A `timestamp(p) with time zone`, or a `timestamp(p)` holding the instant's UTC reading. |
 * | `source-local`, `report-local` | A `timestamp(p)` whose reading is the wall-clock time. |
 * | `date` | A `date`. |
 *
 * Trino holds times to the picosecond and rounds a cast to fewer digits, so
 * every conversion first cuts a time to the millisecond, the precision Novi
 * carries (`DATE_TRUNC('millisecond', …)`). Its documentation does not say
 * what `with_timezone` gives for a reading a clock change skips or shows
 * twice, so readings are read as instants with conversions from UTC alone
 * (`fromLocal`).
 *
 * `date_add` takes a `bigint` and, before version 480, fails on a count past
 * 32 bits (`toIntExact`), which 25 days of milliseconds are: a count that may
 * be larger is added in two units (`fromEpoch`, `addMinutes`). Days and
 * months past 32 bits are past every time Trino holds.
 *
 * A `timestamp(3) with time zone`, which every instant here is converted to,
 * ends in the year 73326 (`CLOCK_END`), well before a `date`, a `timestamp`,
 * or a finer `timestamp with time zone` does, and a cast of a later one
 * fails the statement. So a conversion gives a missing value for it
 * (`TRY_CAST`), and a stored time counts as missing where a result shows
 * none (`keyPresent`).
 */

/** What differs between the products this module writes for. */
export interface TrinoProduct {
  id: string;
  displayName: string;
  /** The longest statement text it takes, in UTF-8 bytes, what its driver adds left out. */
  maxStatementBytes: number;
  /** Whether its SQL has strings between `$$`. */
  dollarQuotes: NativeSyntax["dollarQuotes"];
  /** A value in the final select list its results would not carry as Novi reads it; undefined for others. */
  output?: ((value: Compiled) => Sql | undefined) | undefined;
}

const UTC = raw("'UTC'");
const zone = (name: string): Sql => param(name, "zone");

/**
 * An instant cut to the millisecond, as a `timestamp(3) with time zone`, or
 * missing where that type does not reach it; one held as its UTC reading
 * gets its zone.
 */
const zoned = (instant: Sql): Sql =>
  sql`TRY_CAST(DATE_TRUNC('millisecond', ${instant}) AS timestamp(3) with time zone)`;

/**
 * A wall-clock time cut to the millisecond, as a `timestamp(3)`, or missing
 * where no instant it could name is one `zoned` reaches.
 */
const convertible = (local: Sql): Sql => sql`CAST(${zoned(local)} AS timestamp(3))`;

/** An instant with its zone as the reading of `at`'s clock. */
const reading = (instant: Sql, at: Sql): Sql =>
  sql`CAST(AT_TIMEZONE(${instant}, ${at}) AS timestamp(3))`;

/** A UTC reading as the instant it names. */
const onUtc = (local: Sql): Sql => sql`WITH_TIMEZONE(${local}, ${UTC})`;

/**
 * `local`, cut to the millisecond, read with the offset `name` has a day
 * before (`first`) and a day after (`second`), each as a UTC reading. Every
 * conversion is from UTC, the direction that has one answer at a clock change.
 */
function readWithOffsets(local: Sql, name: string): { first: Sql; second: Sql; at: Sql } {
  const at = zone(name);
  const readWith = (days: Sql) => {
    const near = sql`DATE_ADD('day', ${days}, ${local})`;
    return sql`DATE_ADD('second', - DATE_DIFF('second', ${near}, ${reading(onUtc(near), at)}), ${local})`;
  };
  return { first: readWith(raw("-1")), second: readWith(raw("1")), at };
}

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`. Away from a change `first` and `second` agree.
 * When clocks go back, `first` is the first of two instants while it still
 * shows the reading; when they go forward, a skipped reading shows on
 * neither, and `first` is the reading with the offset before the change.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return zoned(local);
  const cut = convertible(local);
  const { first, second, at } = readWithOffsets(cut, name);
  return onUtc(
    sql`(CASE WHEN ${reading(onUtc(first), at)} <> ${cut} AND ${reading(onUtc(second), at)} = ${cut} THEN ${second} ELSE ${first} END)`,
  );
}

/**
 * `TimeDialect.shownLocal`, with conversions from UTC alone. A reading
 * `second` shows is one the zone shows (its second instant when it shows it
 * twice). Any other is one it skips, or one in the day before a change,
 * where `second` has the offset after the change; `first` has the offset
 * before, so it shows the reading in the second case and the reading past
 * the change in the first.
 */
function shownLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return local;
  const cut = convertible(local);
  const { first, second, at } = readWithOffsets(cut, name);
  return sql`(CASE WHEN ${reading(onUtc(second), at)} = ${cut} THEN ${cut} ELSE ${reading(onUtc(first), at)} END)`;
}

/** The milliseconds from 1970, either way, that a `timestamp(3) with time zone` holds: 2^51. */
const CLOCK_END = 2 ** 51;
const EPOCH_BOUND = raw("2.251799813685248E15");
const HOUR_MS = raw("3600000");

/**
 * Whole milliseconds since 1970, a double, as an instant; missing for a
 * number that is none. Added as hours and the milliseconds left of the last,
 * each within 32 bits; an hour is as long in every zone, which a day is not.
 */
function fromEpoch(count: Sql): Sql {
  const ms = sql`CAST(${count} AS bigint)`;
  return sql`(CASE WHEN ABS(${count}) < ${EPOCH_BOUND} THEN DATE_ADD('millisecond', ${ms} % ${HOUR_MS}, DATE_ADD('hour', ${ms} / ${HOUR_MS}, FROM_UNIXTIME(0))) END)`;
}

/**
 * An instant moved by whole minutes: by hours and the minutes left, each
 * within 32 bits for every move that ends at a time Trino holds.
 */
function addMinutes(instant: Sql, minutes: Sql): Sql {
  const count = sql`CAST(${minutes} AS bigint)`;
  return sql`DATE_ADD('minute', ${count} % 60, DATE_ADD('hour', ${count} / 60, ${instant}))`;
}

/**
 * A regular expression of Novi's own as SQL text. The expressions are
 * written with `^` and `$`; Trino's `$` also matches before a final line
 * break, so the ends are written as the text's own.
 */
const pattern = (expression: string): Sql =>
  quoted(expression.replace(/^\^/, "\\A").replace(/\$$/, "\\z"));

const matches = (text: Sql, expression: string): Sql =>
  sql`REGEXP_LIKE(${text}, ${pattern(expression)})`;

/** The offset at the end of ISO text, in minutes east of UTC; `Z` is 0. */
function isoOffsetMinutes(text: Sql): Sql {
  const offset = sql`COALESCE(REGEXP_EXTRACT(${text}, ${pattern("[+-][0-9]{2}(:?[0-9]{2})?$")}), '+00')`;
  const digits = sql`REPLACE(SUBSTR(${offset}, 2), ':', '')`;
  const minutes = sql`(CAST(SUBSTR(${digits}, 1, 2) AS bigint) * 60 + (CASE WHEN LENGTH(${digits}) = 4 THEN CAST(SUBSTR(${digits}, 3, 2) AS bigint) ELSE 0 END))`;
  return sql`(CASE WHEN SUBSTR(${offset}, 1, 1) = '-' THEN - ${minutes} ELSE ${minutes} END)`;
}

/** ISO text without its offset as a `timestamp(3)`: a space for `T`, and a fraction cut to milliseconds. */
const isoReading = (text: Sql): Sql =>
  sql`CAST(SUBSTR(REPLACE(${text}, 'T', ' '), 1, 23) AS timestamp(3))`;

const PARTS: Record<Exclude<ClockPart, "dow">, string> = {
  year: "YEAR",
  quarter: "QUARTER",
  month: "MONTH",
  day: "DAY",
  hour: "HOUR",
  minute: "MINUTE",
  second: "SECOND",
  doy: "DAY_OF_YEAR",
};

const ADD_UNITS = { day: "'day'", month: "'month'" } as const;

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

const finite = (value: Sql): Sql => sql`(CASE WHEN IS_FINITE(${value}) THEN ${value} END)`;

/** A number as it is, or missing where it may not be finite: text and decimals hold no infinity. */
const finiteOnly = (value: Compiled): Sql =>
  value.nonFinite === true ? finite(value.sql) : value.sql;

/**
 * A value as text. A double from 0.0001 up to 10^15 is written plainly
 * (`1.5`, `20`), as its shortest decimal without trailing zeros; Trino
 * writes every double with an exponent (`1.5E0`), kept for the others.
 */
function asText(value: Compiled): Sql {
  if (value.type === "string") return value.sql;
  if (value.type !== "float") return sql`CAST(${value.sql} AS varchar)`;
  const number = finiteOnly(value);
  const shown = sql`CAST(${number} AS varchar)`;
  // 17 significant digits end within 20 places from 0.0001, and 10^15 has 16 before the point.
  const plain = sql`REGEXP_REPLACE(CAST(CAST(${shown} AS decimal(38, 20)) AS varchar), ${pattern("[.]?0+$")}, '')`;
  return sql`(CASE WHEN ${number} = 0 OR (ABS(${number}) >= 1E-4 AND ABS(${number}) < 1E15) THEN ${plain} ELSE ${shown} END)`;
}

/**
 * A whole number as a `bigint`: Trino computes in the operands' own type
 * and fails past it, where two `tinyint`s have a sum other engines give.
 */
const wide = (value: Compiled): Sql =>
  value.type === "integer" ? sql`CAST(${value.sql} AS bigint)` : value.sql;

const functions: Record<string, FunctionWriter> = {
  // Trino has no exact quantile: `approx_percentile` alone, which gives another
  // number, so a median and a percentile are not offered. Neither are a variance
  // and a standard deviation: Trino's `VAR_SAMP` loses digits far from zero (three
  // values at 1e14 + 1, 2, 4 give 2.3398 where 2.3333 is right).
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...widenedArithmetic(wide),
  bin: binWriter(undefined, wide),
  // Trino's TRIM takes away every kind of white space; Novi's, spaces alone.
  trim: (context) => ({
    sql: sql`REGEXP_REPLACE(${first(context).sql}, ${raw("'\\A +| +\\z'")}, '')`,
    type: "string",
  }),
  // ß has no simple uppercase in Unicode's tables; ẞ, as every other engine makes it.
  upper: (context) => ({
    sql: sql`UPPER(REPLACE(${first(context).sql}, '\u00DF', '\u1E9E'))`,
    type: "string",
  }),
  replace: (context) => {
    // Trino puts the replacement between all characters where it replaces empty text.
    const [text, search, replacement] = context.args as [Compiled, Compiled, Compiled];
    const replaced = sql`REPLACE(${text.sql}, ${search.sql}, ${replacement.sql})`;
    const constant = search.literal?.value;
    return {
      sql:
        typeof constant === "string" && constant !== ""
          ? replaced
          : sql`(CASE WHEN ${search.sql} = '' THEN ${text.sql} ELSE ${replaced} END)`,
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
    if (value.type !== "string") return { sql: sql`CAST(${value.sql} AS double)`, type: "float" };
    // The grammar has white space at the ends alone. A number past a double's range is infinite.
    const written = sql`REGEXP_REPLACE(${value.sql}, ${quoted("[ \t\r\n]+")}, '')`;
    return {
      sql: sql`(CASE WHEN ${matches(value.sql, NUMBER_GRAMMAR)} THEN TRY_CAST(${written} AS double) END)`,
      type: "float",
      nonFinite: true,
    };
  },
  round: (context) => {
    // Whole numbers and decimals round halves away from zero, and a double as the decimal it shows.
    const value = first(context);
    const places = roundDigits(context);
    return {
      sql:
        value.type === "float"
          ? roundShown(finiteOnly(value), places)
          : sql`ROUND(${wide(value)}, ${raw(String(places))})`,
      type: context.call.type,
    };
  },
  // An average of decimals keeps their places in Trino.
  avg: (context) => ({ sql: sql`AVG(CAST(${first(context).sql} AS double))`, type: "float" }),
  "approx-distinct": (context) => ({
    sql: sql`APPROX_DISTINCT(${first(context).sql})`,
    type: "integer",
  }),
};

/** A UUID's text, as Trino writes it. */
const UUID_TEXT = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/** Trino's types offered as text that text functions do not take, or that hold padding. */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  const type = databaseType.trim().toLowerCase();
  const text = sql`CAST(${column} AS varchar)`;
  // Versions differ on whether a cast keeps the spaces a `char` is padded with.
  if (/^char(?:\(|$)/.test(type)) {
    return { sql: sql`REGEXP_REPLACE(${text}, ${raw("' +\\z'")}, '')`, column };
  }
  if (type === "uuid") {
    // Text written another way (capitals) names the same UUID and is not its text.
    const equals = (value: Sql) =>
      sql`(${column} = (CASE WHEN ${matches(value, UUID_TEXT)} THEN TRY_CAST(${value} AS uuid) END))`;
    return { sql: text, column, key: "uuid", equals };
  }
  if (type === "ipaddress" || /^(?:time(?:\(\d+\))? with time zone$|interval\b)/.test(type)) {
    return { sql: text, column };
  }
  return undefined;
}

function storedRead(column: Sql, stored: { databaseType: string | undefined }): StoredRead {
  // Arithmetic on a `real` stays one: it is read as the double that is exactly its value.
  const read =
    stored.databaseType === undefined || /^(?:real|float)$/i.test(stored.databaseType)
      ? sql`CAST(${column} AS double)`
      : column;
  return finiteRead(read, raw("-INFINITY()"), raw("INFINITY()"), undefined, true);
}

/** Milliseconds since 1970 as a UTC reading Trino casts to a time or, its day alone, to a date. */
const readingText = (at: number): string =>
  spaced(new Date(at).toISOString().replace(/^\+0*/, "").replace("Z", ""));

const DAY_MS = 86_400_000;

/**
 * Whether a time kept as `field` says is one a result shows
 * (`Dialect.keyPresent`): a day or a reading within the result's calendar,
 * which Trino's go past at both ends, or an instant `zoned` reaches. The
 * bounds are constants of the column's own kind, so the column is compared
 * as it is stored.
 */
const keyPresent: NonNullable<Dialect["keyPresent"]> = (value, field, settings) => {
  const { baseType, temporalStorage: storage } = field;
  if (baseType === "date") {
    const [start, end] = readableCalendar(settings.reportTimeZone);
    const day = (index: number) => param(readingText(index * DAY_MS).replace(/ .*$/, ""), "date");
    return sql`(${value} BETWEEN ${day(Math.ceil(start / DAY_MS))} AND ${day(Math.floor(end / DAY_MS))})`;
  }
  if (baseType !== "datetime") return undefined;
  if (storage === "iso-text" || storage === "epoch-ms" || storage === "epoch-seconds") {
    return undefined;
  }
  const type = field.databaseType ?? "";
  // This type is `zoned`'s own, and holds nothing past it.
  if (/^timestamp\([0-3]\) with time zone$/i.test(type)) return undefined;
  const withZone = /timestamptz|with time zone/i.test(type);
  // Up to the next millisecond, for the digits a finer time has past the last. A zone's
  // calendar ends on a whole second, and the millisecond after it may be past JavaScript's dates.
  let [start, past] = [readingText(-CLOCK_END), readingText(CLOCK_END)];
  if (!withZone && storage !== "instant") {
    const [first, last] = readableCalendar(settings.sourceTimeZone);
    [start, past] = [readingText(first), readingText(last).replace(/000$/, "001")];
  }
  const bound = (text: string) =>
    withZone
      ? sql`CAST(${param(`${text} UTC`, "text")} AS timestamp(6) with time zone)`
      : param(text, "local");
  return sql`(${value} >= ${bound(start)} AND ${value} < ${bound(past)})`;
};

/** The digits of a second a type of time holds: 3 where the type does not say. */
function secondDigits(databaseType: string): number {
  const found = /^timestamp(?:\((\d{1,2})\))?/i.exec(databaseType);
  return found?.[1] === undefined ? 3 : Number(found[1]);
}

/** The type a time of the kind `value` holds is, as `TimeDialect.exactTime` reads it back. */
function timeTypeOf(value: Compiled): "date" | { digits: number; zoned: boolean } {
  const type = value.databaseType ?? "";
  if (/^timestamp/i.test(type)) {
    return { digits: secondDigits(type), zoned: /timestamptz|with time zone/i.test(type) };
  }
  // Every digit Trino can hold, where the type is not known: a comparison widens the other side.
  return value.time === "date" ? "date" : { digits: 12, zoned: value.time === "instant" };
}

/** An exact number as the `decimal` that holds its digits; null past 38 of them. */
function decimalOf(text: string): string | null {
  const match = /^[-+]?([0-9]+)(?:[.]([0-9]+))?$/.exec(text.trim());
  if (match === null) return null;
  const whole = (match[1] as string).replace(/^0+/, "");
  const scale = (match[2] ?? "").length;
  const precision = Math.max(1, whole.length + scale);
  return precision > 38 ? null : `decimal(${precision}, ${scale})`;
}

/** The dialect of a product that speaks Trino's SQL. */
export function trinoFamily(product: TrinoProduct): Dialect {
  const dialect: Dialect = {
    id: product.id,
    displayName: product.displayName,
    // Neither product documents a limit; each value is a constant beside the statement.
    maxParams: 10_000,
    maxInList: 10_000,
    maxStatementBytes: product.maxStatementBytes,
    // Trino's planner copies a subquery's column into its uses only where it is used once or is
    // a name or a constant.
    fence: null,
    mergesSubqueries: false,
    joinStrategies: new Set(["left", "inner", "right", "full"]),
    // Text is compared by its code points; case through the shared tables.
    departures: new Set(),
    aggregateConflict: null,
    orderByOutputs: "alias",
    orderByInputs: "select",
    freeOrder: null,
    session: {},
    functions,
    quoteIdentifier: quoteWith('"'),
    bind(_index, value, type) {
      switch (type) {
        case "text":
        case "zone":
          return { text: "CAST(? AS varchar)", value };
        case "integer":
          return { text: "CAST(? AS bigint)", value };
        case "number":
          return { text: "CAST(? AS double)", value };
        case "exact": {
          const text = String(value);
          if (fitsInt64(text)) return { text: "CAST(? AS bigint)", value: text.trim() };
          const decimal = value === null ? "decimal(38, 0)" : decimalOf(text);
          if (decimal === null) {
            throw numberOutOfRange(product.displayName, text, "at most 38 digits");
          }
          return { text: `CAST(? AS ${decimal})`, value };
        }
        case "boolean":
          return { text: "CAST(? AS boolean)", value };
        case "date":
          return { text: "CAST(? AS date)", value };
        case "local":
          return {
            text: "CAST(? AS timestamp(3))",
            value: value === null ? null : spaced(String(value)),
          };
        case "instant":
          return {
            text: "CAST(? AS timestamp(3) with time zone)",
            value: value === null ? null : `${spaced(formatLocal(value as number, "UTC"))} UTC`,
          };
        case "list":
          return noList(product.displayName);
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
            const withZone = matches(column, ISO_ZONED);
            if (context.type === "date") {
              return {
                sql: sql`(CASE WHEN ${local} OR ${withZone} THEN CAST(SUBSTR(${column}, 1, 10) AS date) END)`,
                time: "date",
              };
            }
            const written = sql`REGEXP_REPLACE(${column}, ${pattern("(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$")}, '')`;
            const instant = onUtc(
              sql`DATE_ADD('minute', - ${isoOffsetMinutes(column)}, ${isoReading(written)})`,
            );
            return {
              sql: sql`(CASE WHEN ${withZone} THEN ${instant} WHEN ${local} THEN ${fromLocal(isoReading(column), context.sourceZone)} END)`,
              time: "instant",
            };
          }
          case "epoch-seconds":
            // Rounded to the microsecond, so 1.001 is not a double's 1.0009…, then cut.
            return {
              sql: fromEpoch(sql`FLOOR(ROUND(CAST(${column} AS double) * 1E6) / 1E3)`),
              time: "instant",
            };
          case "epoch-ms":
            return { sql: fromEpoch(sql`FLOOR(CAST(${column} AS double))`), time: "instant" };
        }
      },
      ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
      readableWithinCalendar: true,
      finerThanMilliseconds: (type) => !/^timestamp/i.test(type) || secondDigits(type) > 3,
      storedInstant: null,
      // A named zone's text has one reading for two instants when clocks go back, so an instant
      // is written on UTC.
      exactTime: {
        write(value) {
          const type = timeTypeOf(value);
          return type !== "date" && type.zoned
            ? sql`CAST(AT_TIMEZONE(${value.sql}, ${UTC}) AS varchar)`
            : sql`CAST(${value.sql} AS varchar)`;
        },
        read(text, value) {
          const type = timeTypeOf(value);
          const name =
            type === "date"
              ? "date"
              : `timestamp(${type.digits})${type.zoned ? " with time zone" : ""}`;
          return sql`CAST(${param(text, "text")} AS ${raw(name)})`;
        },
      },
      zoneRange: null,
      // A column of UTC readings is compared with a reading, not converted to have a zone.
      instantAs: (type) => (/timestamptz|with time zone/i.test(type) ? "instant" : "local"),
      toLocal: (instant, name) => reading(zoned(instant), name === "UTC" ? UTC : zone(name)),
      fromLocal,
      shownLocal,
      dateToLocal: (date) => sql`CAST(${date} AS timestamp(3))`,
      localToDate: (local) => sql`CAST(${local} AS date)`,
      truncate(local, unit, weekStart) {
        if (unit !== "week") return dateTrunc(unit, local);
        // Trino's own week starts on Monday, which it numbers 1.
        const back = sql`((DAY_OF_WEEK(${local}) + 7 - ${weekStart}) % 7)`;
        return sql`DATE_ADD('day', - ${back}, DATE_TRUNC('day', ${local}))`;
      },
      part: (local, part) =>
        part === "dow" ? sql`(DAY_OF_WEEK(${local}) % 7)` : sql`${word(PARTS, part)}(${local})`,
      addLocal: (local, amount, unit) =>
        sql`DATE_ADD(${word(ADD_UNITS, unit)}, CAST(${amount} AS bigint), ${local})`,
      addMinutes,
      epochSeconds: (value) => sql`TO_UNIXTIME(${value})`,
      epochMilliseconds: (instant) =>
        sql`DATE_DIFF('millisecond', FROM_UNIXTIME(0), ${zoned(instant)})`,
      now: () => raw("NOW()"),
      // An instant is sent as its UTC reading and `UTC`, whatever zone it is stored with.
      output: (value, time) =>
        time === "instant" ? sql`AT_TIMEZONE(${zoned(value)}, ${UTC})` : value,
    },
    orderKey: nullsLast,
    storedText,
    storedRead: (column, stored) =>
      stored.baseType === "float" ? storedRead(column, stored) : undefined,
    finite,
    overflow: "infinity",
    divide(a, b) {
      const [dividend, divisor] = divisionOperands(
        dialect,
        (value) => sql`CAST(${value} AS double)`,
        a,
        b,
      );
      return quotientOf(dividend, divisor, b, (value) => sql`NULLIF(${value}, 0)`);
    },
    // Trino's division of whole numbers rounds toward zero.
    intDivide: (a, b) => sql`(CAST(${a} AS bigint) / CAST(${b} AS bigint))`,
    truncate: (value) => sql`CAST(TRUNCATE(${value}) AS bigint)`,
    toInteger: (value) => sql`CAST(${value} AS bigint)`,
    textMatch: (text, needle, where, caseSensitive) =>
      likeMatch(dialect, translateFold, text, needle, where, caseSensitive),
    // Trino has IS TRUE only since a version later than its services run.
    definite: (condition, negate) =>
      negate ? sql`(NOT COALESCE(${condition}, FALSE))` : sql`COALESCE(${condition}, FALSE)`,
    joinText: (parts) => sql`(${join(parts, " || ")})`,
    output: (value) => product.output?.(value) ?? plainOutput(dialect, value),
    limit: limitClause,
    offset: offsetClause,
    offsetFirst: true,
    keyPresent,
    keyTypes: [
      { baseType: "integer", pattern: "tinyint|smallint|integer|int|bigint", group: "whole" },
      {
        baseType: "decimal",
        pattern: "decimal\\(\\d+,\\s*\\d+\\)",
        group: "same",
        identical: true,
      },
      { baseType: "float", pattern: "double", group: "double" },
      { baseType: "string", pattern: "varchar(?:\\(\\d+\\))?|string", group: "text", text: true },
      { baseType: "string", pattern: "uuid", group: "uuid" },
      { baseType: "boolean", pattern: "boolean", group: "flag" },
      { baseType: "date", pattern: "date", group: "day" },
      {
        baseType: "datetime",
        pattern: "timestamptz|timestamp(?:\\(\\d+\\))?(?: with time zone)?",
        group: "same",
        identical: true,
      },
    ],
    textOrderTotal: true,
    // Text is compared by its UTF-8 bytes; no column has a collation of its own.
    textBytes: "own",
    mapError(error) {
      const name = String(errorField(error, "errorName") ?? "");
      const message = String(errorField(error, "message") ?? "");
      if (name === "NUMERIC_VALUE_OUT_OF_RANGE" || /NUMERIC_VALUE_OUT_OF_RANGE/.test(message)) {
        return numberOverflow(error);
      }
      if (name === "PERMISSION_DENIED") {
        return new NoviError(
          "forbidden",
          "The account Novi signs in with may not read this. Ask the data source's administrator to grant it.",
          { cause: error },
        );
      }
      if (/^EXCEEDED_(?:TIME_LIMIT|CPU_LIMIT)$/.test(name))
        return engineError("query-timeout", error);
      if (/^(?:USER|ADMINISTRATIVELY)_(?:CANCELED|KILLED)$/.test(name)) {
        return engineError("query-cancelled", error);
      }
      return engineError("query-failed", error);
    },
    syntax: {
      optionalClauses: true,
      tagKinds: ["value", "field-filter"],
      strings: [{ quote: "'", backslash: false }],
      escapeStrings: false,
      dollarQuotes: product.dollarQuotes,
      identifierCase: "insensitive",
      identifiers: ['"'],
      dashCommentNeedsSpace: false,
      hashComments: false,
      nestedBlockComments: false,
      executableComments: false,
      placeholders: { question: true, dollarNumber: false, named: [] },
    },
    defaultTemporalStorage: "local",
    nativeColumns: {
      ...namedColumns,
      // Names are compared without case, quoted ones too.
      key: (name) => name.toLowerCase(),
      unnamed: (name) => /^_col[0-9]+$/.test(name),
    },
    nativeTimes: [
      { pattern: /^timestamp(?:\(\d+\))? with time zone$/i, time: "instant" },
      { pattern: /^timestamp(?:\(\d+\))?$/i, time: "source-local" },
    ],
  };
  return dialect;
}
