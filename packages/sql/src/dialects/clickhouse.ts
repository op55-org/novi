import { formatLocal, NoviError } from "@novi/core";
import { quantileOf, roundDigits, roundLarge, STANDARD_FUNCTIONS } from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredText,
  TextMatch,
} from "../dialect.ts";
import { join, param, raw, type Sql, sql, word } from "../sql.ts";
import { upperTable } from "./case.ts";
import { exactWriters } from "./clickhouse-exact.ts";
import { bindList } from "./clickhouse-lists.ts";
import {
  asDoubleText,
  divisionOperands,
  engineError,
  errorField,
  FOLD_FROM,
  FOLD_KEEP,
  FOLD_TO,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  namedColumns,
  nullsLast,
  offsetClause,
  quoted,
  quotientOf,
  scaleOf,
  spaced,
} from "./common.ts";

/**
 * ClickHouse 24.3 and later, with the analyzer; written and tested against
 * 26.11. Its defaults differ from standard SQL in ways that change answers,
 * so the dialect declares the settings its SQL relies on (`SETTINGS`), and
 * the driver sends them with every statement.
 *
 * Time values are typed by what they are:
 *
 * | Kind | ClickHouse value |
 * | --- | --- |
 * | `instant` | A `DateTime` or `DateTime64` of any zone: ClickHouse stores an instant, and the zone only changes how it reads. |
 * | `source-local`, `report-local` | A `DateTime64(3)` without a zone, read on UTC (`session_timezone`), whose reading is the wall-clock time. |
 * | `date` | A `Date` or `Date32`. |
 *
 * A column stored as `local` is read on UTC too: its UTC reading is the
 * wall-clock time (see "Connecting ClickHouse" in docs/running.md).
 *
 * Text is compared byte for byte; ignoring case is Unicode simple case
 * folding, as on every engine. Exact numbers are computed in a type that
 * holds every result (`clickhouse-exact.ts`), so they never wrap around as
 * ClickHouse's own arithmetic does.
 */

/**
 * The settings every statement runs with. Each keeps an answer the same as
 * on other engines, whatever the user's settings profile says:
 *
 * - `join_use_nulls`: an outer join's unmatched columns are missing, not
 *   zero or empty text; `join_default_strictness` and
 *   `any_join_distinct_right_table_keys`: a join keeps every match.
 * - `transform_null_in`: `IN` never matches a missing value.
 * - `aggregate_functions_null_for_empty` and
 *   `empty_result_for_aggregation_by_empty_set`: aggregates are written with
 *   `OrNull` where they must be missing over no rows, and a total over no
 *   rows is one row.
 * - `enable_analyzer`, `enable_positional_arguments`,
 *   `prefer_column_name_to_alias`: names and `GROUP BY 1, 2` read as written.
 * - `session_timezone`: values without a zone read on UTC.
 * - `limit`, `offset`, `extremes`: nothing is cut from or added to a result.
 * - the `*_overflow_mode` settings: a profile limit fails a statement
 *   rather than cutting its answer short. (The driver sets the result
 *   limits itself.)
 * - `skip_unavailable_shards`: a cluster's answer is never partial.
 * - `precise_float_parsing`: text read as a number (`to-number`) is the
 *   double nearest it. Without it, about a third of doubles written as text
 *   read back as a neighbouring double.
 */
const SETTINGS = {
  join_use_nulls: 1,
  join_default_strictness: "ALL",
  any_join_distinct_right_table_keys: 0,
  transform_null_in: 0,
  aggregate_functions_null_for_empty: 0,
  empty_result_for_aggregation_by_empty_set: 0,
  enable_analyzer: 1,
  enable_positional_arguments: 1,
  prefer_column_name_to_alias: 0,
  session_timezone: "UTC",
  limit: 0,
  offset: 0,
  extremes: 0,
  read_overflow_mode: "throw",
  timeout_overflow_mode: "throw",
  group_by_overflow_mode: "throw",
  sort_overflow_mode: "throw",
  set_overflow_mode: "throw",
  join_overflow_mode: "throw",
  distinct_overflow_mode: "throw",
  transfer_overflow_mode: "throw",
  skip_unavailable_shards: 0,
  precise_float_parsing: 1,
} as const;

/**
 * The seconds since 1970 a `DateTime64(3)` holds, each end as a server of
 * 26.8 or later has it (years 1 to 9999) and as an earlier one does (1900 to
 * 2299), which shows the end of its years for a count past it. The server is
 * asked which it is, a constant of the statement.
 */
const FIRST_SECOND = [-62_135_596_800, -2_208_988_800] as const;
const END_SECOND = [253_402_300_800, 10_413_792_000] as const;

/**
 * A stored count since 1970 (`perSecond` 1 or 1000) as `convert` reads it,
 * missing past those years. The conversion works out the value beneath a
 * missing one too, and fails where that is infinite or past an `Int64`, so
 * it is given 0 there.
 */
function fromCount(count: Sql, perSecond: 1 | 1000, convert: (count: Sql) => Sql): Sql {
  const [from, to] = [FIRST_SECOND, END_SECOND].map((ends) => {
    const [wide, narrow] = ends.map((end) => raw(asDoubleText(end * perSecond))) as [Sql, Sql];
    return sql`if(toYear(toDateTime64(253402300799, 3, 'UTC')) = 9999, ${wide}, ${narrow})`;
  }) as [Sql, Sql];
  const held = sql`if(${count} >= ${from} AND ${count} < ${to}, ${count}, NULL)`;
  return sql`if(isNull(${held}), NULL, ${convert(sql`ifNull(${held}, 0)`)})`;
}

const zone = (name: string): Sql => param(name, "zone");

/**
 * A date and time as a `DateTime64(3)` without a zone: the same instant,
 * read on UTC. ClickHouse's own conversions of wall-clock time refuse a
 * value whose type names a zone.
 */
const plain = (value: Sql): Sql => sql`toDateTime64(${value}, 3, '')`;

/** A wall-clock time in `name` as an instant, by the rule of `TimeDialect.fromLocal`. */
function fromLocal(local: Sql, name: string): Sql {
  const reading = plain(local);
  if (name === "UTC") return reading;
  // `toUTCTimestamp` reads a reading the zone shows twice as the first
  // instant, but one it skips with the offset after the change. The reading
  // the result shows again is then off by the gap, which is added back.
  const instant = sql`toUTCTimestamp(${reading}, ${zone(name)})`;
  const shown = sql`fromUTCTimestamp(${instant}, ${zone(name)})`;
  return sql`addMilliseconds(${instant}, toUnixTimestamp64Milli(${reading}) - toUnixTimestamp64Milli(${shown}))`;
}

const PARTS: Record<Exclude<ClockPart, "dow">, string> = {
  year: "toYear",
  quarter: "toQuarter",
  month: "toMonth",
  day: "toDayOfMonth",
  hour: "toHour",
  minute: "toMinute",
  second: "toSecond",
  doy: "toDayOfYear",
};

const INTERVALS = {
  minute: "INTERVAL 1 MINUTE",
  hour: "INTERVAL 1 HOUR",
  day: "INTERVAL 1 DAY",
  month: "INTERVAL 1 MONTH",
  quarter: "INTERVAL 1 QUARTER",
  year: "INTERVAL 1 YEAR",
} as const;

const ADD = { day: "addDays", month: "addMonths" } as const;

/** Whether text matches a pattern (RE2, which reads `ISO_LOCAL` and the like as every engine does). */
const matches = (text: Sql, pattern: string): Sql => sql`match(${text}, ${quoted(pattern)})`;

/**
 * Lowercase one character to one, as the other engines do. ClickHouse's
 * `lowerUTF8` applies Unicode's full mapping, which differs from the simple
 * one only for `İ` (two characters), and reads `Σ` at the end of a word as
 * `ς`; those two are mapped to their simple lowercase before it.
 */
function lower(text: Sql): Sql {
  return sql`lowerUTF8(translateUTF8(${text}, '\u0130\u03A3', 'i\u03C3'))`;
}

/**
 * Uppercase one character to one, as the other engines do: Unicode's simple
 * uppercase mapping, character by character (`translateUTF8` with
 * `upperTable`). ClickHouse's `upperUTF8` applies the full mapping, which
 * makes `ß` two letters and takes some 70 Greek letters and ligatures apart:
 * too many to set aside around it.
 */
function upper(text: Sql): Sql {
  const table = upperTable();
  return sql`translateUTF8(${text}, ${quoted(table.from)}, ${quoted(table.to)})`;
}

/** Unicode simple case folding, from `lower` (see `FOLD_FROM`). */
function fold(text: Sql): Sql {
  const kept = sql`translateUTF8(${text}, ${quoted(FOLD_KEEP.from)}, ${quoted(FOLD_KEEP.to)})`;
  return sql`translateUTF8(${lower(kept)}, ${quoted(FOLD_FROM)}, ${quoted(FOLD_TO)})`;
}

/** Whether `text` holds `needle` where asked; byte for byte, so `%` and `_` are themselves. */
function textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
  const haystack = caseSensitive ? text : fold(text);
  const pattern = caseSensitive ? needle.sql : fold(needle.sql);
  switch (where) {
    case "contains":
      return sql`(position(${haystack}, ${pattern}) > 0)`;
    case "starts":
      return sql`startsWith(${haystack}, ${pattern})`;
    case "ends":
      return sql`endsWith(${haystack}, ${pattern})`;
  }
}

const first = (context: { args: Compiled[] }): Compiled => context.args[0] as Compiled;

/**
 * An aggregate that is missing over no rows, as on other engines. With
 * `keepTime` (the smallest and largest) the time is picked in time order.
 */
const orNull =
  (name: string, keepTime = false): FunctionWriter =>
  (context) => {
    const given = first(context);
    const value = keepTime && given.time !== undefined ? context.time.sortable(given) : given;
    return {
      sql: sql`${raw(name)}OrNull(${value.sql})`,
      type: context.call.type,
      time: keepTime ? value.time : undefined,
      reading: keepTime ? value.reading : undefined,
    };
  };

/** A type without the `Nullable` and `LowCardinality` around it. */
function bare(type: string): string {
  let inner = type.trim();
  for (;;) {
    const wrapped = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(inner);
    if (wrapped === null) return inner;
    inner = (wrapped[1] as string).trim();
  }
}

/** A UUID's text, as `toString` writes it. */
const UUID_TEXT = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";
const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
/** An IPv4 address's text, as `toString` writes it. */
const IPV4_TEXT = `'^(${OCTET}[.]){3}${OCTET}$'`;

/**
 * ClickHouse's types offered as text that do not behave as text, read as
 * text: an enum sorts by its numbers, a UUID and an address by their bits,
 * a `FixedString` keeps the zero bytes it is padded with, and text
 * functions refuse all but the last. Equality compares the stored column
 * where the text converts to it exactly; a conversion that would fail on
 * other text is guarded, so the comparison is false instead.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  const type = bare(databaseType);
  const text = sql`toString(${column})`;
  // Text that names no value of the enum equals none, without an error.
  if (/^Enum(?:8|16)?\(/.test(type)) {
    return { sql: text, column, key: type, equals: (value) => sql`(${column} = ${value})` };
  }
  if (type === "UUID") {
    const equals = (value: Sql) =>
      sql`(${column} = toUUIDOrNull(if(match(${value}, ${raw(UUID_TEXT)}), ${value}, '')))`;
    return { sql: text, column, key: type, equals };
  }
  if (type === "IPv4") {
    const equals = (value: Sql) =>
      sql`(${column} = toIPv4OrNull(if(match(${value}, ${raw(IPV4_TEXT)}), ${value}, '')))`;
    return { sql: text, column, key: type, equals };
  }
  if (type === "IPv6") return { sql: text, column, key: type };
  const fixed = /^FixedString\((\d+)\)$/.exec(type);
  if (fixed !== null) {
    const size = raw(String(Number(fixed[1])));
    return {
      sql: sql`replaceRegexpOne(${text}, concat(char(0), '+$'), '')`,
      column,
      key: type,
      equals: (value) =>
        sql`(${column} = toFixedString(substring(${value}, 1, ${size}), ${size}) AND length(${value}) <= ${size})`,
    };
  }
  return undefined;
}

/** The sample variance, stable far from zero; missing for fewer than two values. */
const variance =
  (root: boolean): FunctionWriter =>
  (context) => {
    const value = sql`toFloat64(${first(context).sql})`;
    const stable = root ? sql`stddevSampStable(${value})` : sql`varSampStable(${value})`;
    return { sql: sql`if(count(${value}) > 1, ${stable}, NULL)`, type: "float" };
  };

/** A quantile between values (as `PERCENTILE_CONT`); missing over no rows. */
const quantile =
  (fraction: Sql): FunctionWriter =>
  (context) =>
    quantileOf(
      context,
      (value) => sql`quantileExactInclusiveOrNull(${fraction})(${value})`,
      (value) => sql`toFloat64(${value})`,
    );

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  lower: (context) => ({ sql: lower(first(context).sql), type: "string" }),
  upper: (context) => ({ sql: upper(first(context).sql), type: "string" }),
  length: (context) => ({ sql: sql`lengthUTF8(${first(context).sql})`, type: "integer" }),
  substring: (context) => {
    // Characters, not bytes; a start before the first character counts
    // positions before it, as in SQL (ClickHouse counts from the end).
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    // `greatest` skips a missing argument; `if` keeps it missing.
    const from = sql`toInt64(${start.sql})`;
    const begin = sql`if(${from} < 1, 1, ${from})`;
    if (length === undefined) {
      return { sql: sql`substringUTF8(${text.sql}, ${begin})`, type: "string" };
    }
    const end = sql`(${from} + toInt64(${length.sql}))`;
    const count = sql`if(${end} < ${begin}, 0, ${end} - ${begin})`;
    return { sql: sql`substringUTF8(${text.sql}, ${begin}, ${count})`, type: "string" };
  },
  replace: (context) => {
    const [text, find, replacement] = context.args as [Compiled, Compiled, Compiled];
    return { sql: sql`replaceAll(${text.sql}, ${find.sql}, ${replacement.sql})`, type: "string" };
  },
  // Its `exp` is an approximation on x86 servers, right to 12 digits (`exp(1)` is
  // 2.71828182846…06), and its `pow` is not. `e()` is the double nearest e, and the
  // factor is what the exact e adds to its power: 1 + x × (e - e()) / e.
  exp: (context) => {
    const value = first(context).sql;
    return {
      sql: sql`(pow(e(), ${value}) * (1 + ${value} * ${raw("5.318237706605892e-17")}))`,
      type: "float",
    };
  },
  concat: (context) => ({
    sql: sql`concat(${join(
      context.args.map((arg) => sql`ifNull(toString(${arg.sql}), '')`),
      ", ",
    )})`,
    type: "string",
  }),
  "count-distinct": (context) => ({ sql: sql`uniqExact(${first(context).sql})`, type: "integer" }),
  "approx-distinct": (context) => ({ sql: sql`uniq(${first(context).sql})`, type: "integer" }),
  ...exactWriters({
    // Over a group of the step's groupings, which holds a row, `sum` is
    // missing exactly where the values are (a column that can hold none
    // has a value in each row); over a whole step it is 0 for no rows.
    sum: (value, context) => (context.inGroups ? sql`sum(${value})` : sql`sumOrNull(${value})`),
    min: orNull("min", true),
    max: orNull("max", true),
    roundDouble: (context) => {
      // Doubles are rounded as written: ClickHouse rounds a double's halves
      // to even, and a decimal's away from zero. A double is first written
      // as the shortest decimal that reads back as it, which is how it
      // shows, and rounded as that decimal.
      const value = first(context);
      const places = roundDigits(context);
      const digits = raw(String(places));
      const decimal = sql`toDecimal128OrNull(toString(${value.sql}), 18)`;
      // From 1e19 a double is a whole number (`roundLarge`).
      const large = roundLarge(
        value.sql,
        places,
        sql`toFloat64(round(toDecimal128OrNull(toString(${value.sql}), 0), ${digits}))`,
      );
      return {
        sql: sql`if(abs(${value.sql}) < 1e19, toFloat64(round(${decimal}, ${digits})), ${large})`,
        type: context.call.type,
      };
    },
  }),
  variance: variance(false),
  stddev: variance(true),
  median: quantile(raw("0.5")),
  // ClickHouse steps from the first value even at the first position
  // (`a + 0 × (b - a)`), which is not a number where `b - a` leaves the
  // range; the first value is the smallest.
  percentile: (context) =>
    Number(context.call.options.p) === 0
      ? quantileOf(
          context,
          (value) => sql`minOrNull(${value})`,
          (value) => sql`toFloat64(${value})`,
        )
      : quantile(param(Number(context.call.options.p), "number"))(context),
  "to-number": (context) => {
    const value = first(context);
    if (value.type !== "string") return { sql: sql`toFloat64(${value.sql})`, type: "float" };
    const number = sql`toFloat64OrNull(trimBoth(${value.sql}, ${quoted(" \t\r\n")}))`;
    // Beyond the range of a double, the text reads as infinity.
    return {
      sql: sql`if(${matches(value.sql, NUMBER_GRAMMAR)} AND isFinite(${number}), ${number}, NULL)`,
      type: "float",
    };
  },
  "to-text": (context) => {
    const value = first(context);
    // Instants as their UTC reading, whatever zone their type names.
    const text =
      value.time === "instant" ? sql`toString(${value.sql}, 'UTC')` : sql`toString(${value.sql})`;
    return { sql: text, type: "string" };
  },
};

/**
 * The ClickHouse type of a parameter of `kind`, for a value that is
 * present; a list's is an `Array` of its values' type, named by
 * `bindList` or else their kind's.
 */
function paramType(
  kind: Parameters<Dialect["bind"]>[2],
  value: unknown,
  element?: Parameters<Dialect["bind"]>[2],
  elementType?: string,
): string {
  switch (kind) {
    case "list":
      return `Array(${elementType ?? paramType(element ?? "text", undefined)})`;
    case "text":
    case "zone":
      return "String";
    case "integer":
      return "Int64";
    case "number":
      return "Float64";
    case "exact":
      return `Decimal(38, ${Math.min(38, scaleOf(value as string))})`;
    case "boolean":
      return "Bool";
    case "date":
      return "Date32";
    case "local":
      return "DateTime64(3)";
    case "instant":
      return "DateTime64(3, 'UTC')";
  }
}

/** ClickHouse error codes, by what they mean for a person. */
const TIMEOUT = new Set([159, 160]);
const CANCELLED = new Set([394]);
const TOO_MUCH_READ = new Set([158, 307, 396]);
const UNAVAILABLE = new Set([81, 192, 193, 194, 195, 210, 279, 516]);
const FORBIDDEN = new Set([497]);

export const clickhouse: Dialect = {
  id: "clickhouse",
  displayName: "ClickHouse",
  // The driver sends each value as a field of the request's form, beside
  // the statement's own; ClickHouse's HTTP interface takes 1,000 such
  // values (`http_max_fields`, a server setting a request cannot raise).
  maxParams: 1_000,
  // Computes a subquery's columns once: no fence.
  fence: null,
  mergesSubqueries: false,
  aggregateConflict: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  definite: null,
  maxInList: 1_000,
  // And each field, the statement's text included, of up to 128 KiB
  // (`http_max_field_value_size`).
  maxStatementBytes: 131_072,
  // A list of choices is one `Array` parameter: `x IN {p1:Array(Int64)}`.
  bindList,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text in byte order, compared character for character; case one character to one.
  departures: new Set(),
  functions,
  quoteIdentifier(name) {
    if (name.includes("\u0000")) {
      throw new NoviError(
        "invalid-query",
        "A table or column name contains a character that cannot be written.",
      );
    }
    // ClickHouse reads backslash escapes inside quoted names.
    return `\`${name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;
  },
  namesParams: true,
  bind(index, value, type, element, elementType) {
    // Typed query parameters: `{p1:Int64}`. The driver sends the value of
    // `{pN:…}` as the statement's parameter `pN`; a missing value needs a
    // `Nullable` type.
    const name = `p${index}`;
    const typed = paramType(type, value, element, elementType);
    const text = `{${name}:${value === null ? `Nullable(${typed})` : typed}}`;
    if (value === null) return { text, value };
    switch (type) {
      case "local":
        return { text, value: spaced(String(value)) };
      case "instant":
        return { text, value: spaced(formatLocal(value as number, "UTC")) };
      default:
        return { text, value };
    }
  },
  time: {
    read(column, storage, context) {
      switch (storage) {
        case "instant":
          return { sql: column, time: "instant" };
        case "local":
          return { sql: plain(column), time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text": {
          const local = matches(column, ISO_LOCAL);
          const zoned = matches(column, ISO_ZONED);
          if (context.type === "date") {
            return {
              sql: sql`if(${local} OR ${zoned}, toDate32OrNull(substring(${column}, 1, 10)), NULL)`,
              time: "date",
            };
          }
          // ClickHouse's parser reads `Z` but not `z`.
          const offset = sql`parseDateTime64BestEffortOrNull(replaceRegexpOne(${column}, 'z$', 'Z'), 3, 'UTC')`;
          const reading = fromLocal(
            sql`parseDateTime64BestEffortOrNull(${column}, 3, '')`,
            context.sourceZone,
          );
          return {
            sql: sql`multiIf(${zoned}, ${offset}, ${local}, ${reading}, NULL)`,
            time: "instant",
          };
        }
        case "epoch-seconds": {
          // Multiplied in its own type, a single would be minutes off.
          const single = /Float32/.test(context.databaseType ?? "");
          return {
            sql: fromCount(
              column,
              1,
              (count) => sql`toDateTime64(${single ? sql`toFloat64(${count})` : count}, 3, 'UTC')`,
            ),
            time: "instant",
          };
        }
        case "epoch-ms":
          return {
            sql: fromCount(
              column,
              1000,
              (count) => sql`fromUnixTimestamp64Milli(toInt64(floor(${count})), 'UTC')`,
            ),
            time: "instant",
          };
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    // A `DateTime64` of more than three digits; `DateTime` holds seconds.
    finerThanMilliseconds: (type) => /DateTime64\(\s*[4-9]/.test(type),
    storedInstant: null,
    // As the reading of UTC's clock to the value's own digits, read back as an instant to as many;
    // a date as its day, read back as one.
    exactTime: {
      write: (value) =>
        value.time === "date" ? sql`toString(${value.sql})` : sql`toString(${value.sql}, 'UTC')`,
      read: (text, value) => {
        if (value.time === "date") return sql`toDate32(${param(text, "text")})`;
        const digits = /\.(\d{1,9})$/.exec(text)?.[1]?.length ?? 0;
        return sql`toDateTime64(${param(text, "text")}, ${raw(String(digits))}, 'UTC')`;
      },
    },
    zoneRange: null,
    toLocal: (instant, name) =>
      name === "UTC" ? plain(instant) : sql`fromUTCTimestamp(${plain(instant)}, ${zone(name)})`,
    fromLocal,
    dateToLocal: (date) => sql`toDateTime64(${date}, 3, '')`,
    localToDate: (local) => sql`toDate32(${local})`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return sql`toStartOfInterval(${local}, ${word(INTERVALS, unit)})`;
      const back = sql`toInt64((toDayOfWeek(${local}, 2) + 7 - ${weekStart}) % 7)`;
      return sql`subtractDays(toStartOfInterval(${local}, INTERVAL 1 DAY), ${back})`;
    },
    // `toDayOfWeek` in mode 2 counts from 0 for Sunday.
    part: (local, part) =>
      part === "dow"
        ? sql`toInt64(toDayOfWeek(${local}, 2))`
        : sql`toInt64(${word(PARTS, part)}(${local}))`,
    addLocal: (local, amount, unit) => sql`${word(ADD, unit)}(${local}, toInt64(${amount}))`,
    addMinutes: (instant, minutes) => sql`addMinutes(${instant}, toInt64(${minutes}))`,
    epochMilliseconds: (value) => sql`toUnixTimestamp64Milli(toDateTime64(${value}, 3, 'UTC'))`,
    epochSeconds: (value) => sql`(toUnixTimestamp64Milli(toDateTime64(${value}, 3)) / 1000)`,
    now: () => raw("now64(3)"),
    // Instants as their UTC reading, wall-clock times as their reading:
    // text, so the zone in a value's type never changes how it reads.
    output: (value, time) => (time === "date" ? value : sql`toString(${value}, 'UTC')`),
  },
  orderKey: nullsLast,
  storedText,
  // ClickHouse uses a Float64 sort key only against a Float64: a whole
  // number a double holds is bound as one.
  storedRead: (column, stored) =>
    stored.baseType === "float"
      ? finiteRead(
          column,
          raw("-inf"),
          raw("inf"),
          (constant) =>
            typeof constant.literal?.value === "number" &&
            Number.isSafeInteger(constant.literal.value)
              ? param(constant.literal.value, "number")
              : constant.sql,
          true,
        )
      : undefined,
  finite: (value) => sql`ifNotFinite(${value}, NULL)`,
  overflow: "infinity",
  divide: (a, b) => {
    const [dividend, divisor] = divisionOperands(
      clickhouse,
      (value) => sql`toFloat64(${value})`,
      a,
      b,
    );
    return quotientOf(dividend, divisor, b, (value) => sql`nullIf(${value}, 0)`);
  },
  intDivide: (a, b) => sql`intDiv(${a}, ${b})`,
  truncate: (value) => sql`trunc(${value})`,
  toInteger: (value) => sql`toInt64(${value})`,
  textMatch,
  joinText: (parts) => sql`concat(${join(parts, ", ")})`,
  output(value) {
    if (value.time !== undefined) return clickhouse.time.output(value.sql, value.time);
    // Conditions are 0 or 1 in ClickHouse; the driver reads `Bool` as true or false.
    if (value.type === "boolean") return sql`toBool(${value.sql})`;
    return value.sql;
  },
  limit: limitClause,
  offset: offsetClause,
  transferChecks: {
    // The server sanitizes JSON text before the driver sees it. Tag
    // valid bytes there, preserving a genuine replacement character.
    utf8: {
      project: (value) =>
        sql`if(isNull(${value}), ${value}, if(isValidUTF8(${value}), concat(${param("v", "text")}, ${value}), ${param("", "text")}))`,
      accepts: (value) => typeof value === "string" && value.startsWith("v"),
      marker: { bytes: 1, remove: (value) => value.slice(1) },
    },
  },
  keyTypes: [
    {
      baseType: "float",
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}Float64\\){0,2}",
      group: "double",
    },
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(Int(?:8|16|32|64|128))\\){0,2}",
      group: "signed",
    },
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(UInt(?:8|16|32|64|128))\\){0,2}",
      group: "unsigned",
    },
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(U?Int256)\\){0,2}",
      group: "same",
      identical: true,
    },
    {
      baseType: "decimal",
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(Decimal\\(\\d+,\\s*\\d+\\))\\){0,2}",
      group: "same",
      identical: true,
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: "utf8",
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(String)\\){0,2}",
      group: "text",
      text: true,
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(UUID)\\){0,2}",
      group: "uuid",
    },
    {
      baseType: "date",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(Date(?:32)?)\\){0,2}",
      group: "day",
    },
    {
      baseType: "boolean",
      keepsKeyOnTransfer: true,
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(Bool)\\){0,2}",
      group: "flag",
    },
    {
      baseType: "datetime",
      pattern: "(?:(?:Nullable|LowCardinality)\\(){0,2}(DateTime(?:64)?(?:\\([^()]*\\))?)\\){0,2}",
      group: "same",
      identical: true,
    },
  ],
  keyPresent(value, field, settings) {
    const storage = field.temporalStorage;
    if (storage !== "epoch-ms" && storage !== "epoch-seconds") return;
    // The reading is missing outside the server's own years, which are
    // fewer than the result calendar's: no other bound is needed.
    const read = clickhouse.time.read(value, storage, {
      type: "datetime",
      sourceZone: settings.sourceTimeZone,
    });
    return sql`${read.sql} IS NOT NULL`;
  },
  textOrderTotal: true,
  // Strings compare by their bytes, and no column has a collation of its own.
  textBytes: "own",
  // A MergeTree table is read in its sorting key's order, and stops at a
  // limit, where the order starts with the key (`optimize_read_in_order`,
  // on by default; "Optimization of Data Reading" under ORDER BY).
  freeOrder: (table) => table.sortKey ?? [],
  mapError(error) {
    const code = Number(errorField(error, "code") ?? Number.NaN);
    const details = Number.isNaN(code) ? undefined : { code: String(code) };
    if (TIMEOUT.has(code)) return engineError("query-timeout", error, details);
    if (CANCELLED.has(code)) return engineError("query-cancelled", error, details);
    if (UNAVAILABLE.has(code)) return engineError("datasource-unavailable", error, details);
    if (FORBIDDEN.has(code)) {
      return new NoviError(
        "forbidden",
        "The database user Novi signs in with may not read this. Ask the database's administrator to grant it.",
        details === undefined ? { cause: error } : { cause: error, details },
      );
    }
    if (TOO_MUCH_READ.has(code)) {
      return new NoviError(
        "query-failed",
        "This query reads more data than this data source allows. Narrow it with filters, or ask an administrator to raise the limit.",
        details === undefined ? { cause: error } : { cause: error, details },
      );
    }
    return engineError("query-failed", error, details);
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: true }],
    escapeStrings: false,
    dollarQuotes: true,
    identifierCase: "exact",
    identifiers: ['"', "`"],
    identifierBackslash: true,
    dashCommentNeedsSpace: false,
    hashComments: true,
    nestedBlockComments: true,
    executableComments: false,
    placeholders: { question: false, dollarNumber: false, named: [], braces: true },
  },
  defaultTemporalStorage: "instant",
  session: { settings: SETTINGS },
  // With d0.x present the analyzer takes d0.`x` to mean that output.
  nativeColumns: {
    ...namedColumns,
    reference: "unqualified",
    // SELECT a.*, b.* can report orders and b.orders instead of two orders.
    unqualifiedName: (name) => (name.includes(".") ? name.slice(name.indexOf(".") + 1) : undefined),
  },
  // `DateTime` and `DateTime64` hold instants, with their zone or the server's.
  nativeTimes: [
    { pattern: /^(?:(?:Nullable|LowCardinality)\()*DateTime(?:64)?\b/, time: "instant" },
  ],
};
