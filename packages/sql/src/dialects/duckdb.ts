import type { TimeUnit } from "@novi/core";
import { DUCKDB_KEY_TYPES, readableCalendar } from "@novi/core";
import {
  binWriter,
  quantileOf,
  roundDigits,
  roundLarge,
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
import { join, param, raw, render, type Sql, sql, word } from "../sql.ts";
import {
  asciiName,
  engineError,
  errorField,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  likeMatch,
  limitClause,
  NUMBER_GRAMMAR,
  noList,
  nullsLast,
  numberOverflow,
  offsetClause,
  PAST_MILLISECONDS,
  plainOutput,
  quoted,
  quoteWith,
  quotientOf,
  scaleOf,
  spaced,
  translateFold,
} from "./common.ts";

/** DuckDB, with its ICU time zones. */

const UNSIGNED_HUGE =
  "DuckDB cannot compute with UHUGEINT numbers exactly, so Novi does not offer this calculation on them.";

/**
 * A whole number as DuckDB's widest whole-number type, `HUGEINT` (128
 * bits), for arithmetic. DuckDB keeps arithmetic on a type in that type and
 * fails past it (two `TINYINT`s cannot add up to 128, and a `BIGINT` at its
 * largest cannot add 1); in a `HUGEINT` a result fails only past 128 bits,
 * which no sum, difference, or bin of 64-bit numbers reaches. `UHUGEINT`,
 * which a `HUGEINT` does not hold, is refused.
 */
function wide(value: Compiled, context: CallContext): Sql {
  const type = value.databaseType?.toUpperCase();
  if (type === "UHUGEINT") return context.unsupported(UNSIGNED_HUGE).sql;
  return sql`CAST(${value.sql} AS HUGEINT)`;
}

/** Whole numbers widened (`wide`): the result is a `HUGEINT`. */
const wideTagged =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const written = writer(context);
    return written.type === "integer" ? { ...written, databaseType: "HUGEINT" } : written;
  };

/** The digits of a `DECIMAL(p, s)`, and how many follow the point, where the type is known. */
function decimalDigits(number: Compiled): { precision: number; scale: number } | undefined {
  const found = /^DECIMAL\((\d+),\s*(\d+)\)$/i.exec(number.databaseType ?? "");
  return found === null ? undefined : { precision: Number(found[1]), scale: Number(found[2]) };
}

/** The most places a decimal binned exactly may have: its remainder then stays within 31 digits. */
const BIN_PLACES = 12;

/**
 * A decimal's remainder by a whole width, exactly. DuckDB computes the
 * remainder of a decimal of 38 digits as a double, so it is taken in two
 * parts that stay small: the whole part's, as a `HUGEINT`, and the
 * fraction, which is less than one.
 */
function decimalRemainder(x: Sql, width: Sql, number: Compiled): Sql {
  const places = decimalDigits(number)?.scale ?? 0;
  const whole = sql`TRUNC(${x})`;
  const fraction = sql`CAST(${x} - ${whole} AS DECIMAL(${raw(String(places + 1))}, ${raw(String(places))}))`;
  return sql`(CAST(CAST(${whole} AS HUGEINT) % ${width} AS DECIMAL(19, 0)) + ${fraction})`;
}

/**
 * Bins (`binWriter`) of whole numbers as `HUGEINT`s, and of decimals of at
 * most `BIN_PLACES` places, whose remainders are found in parts
 * (`decimalRemainder`). A decimal of more places, or whose type is not
 * known, is refused.
 */
const bin: FunctionWriter = (context) => {
  const number = context.args[0] as Compiled;
  if (number.type === "decimal" && (decimalDigits(number)?.scale ?? BIN_PLACES + 1) > BIN_PLACES) {
    return context.unsupported(
      `DuckDB cannot put decimals of more than ${BIN_PLACES} places, or of a type it did not report, in bins exactly, so Novi does not offer bins of them.`,
    );
  }
  return wideTagged(
    binWriter(
      undefined,
      (value, inner) => (value.type === "integer" ? wide(value, inner) : value.sql),
      undefined,
      (x, width, value) =>
        value.type === "decimal" ? decimalRemainder(x, width, value) : sql`(${x} % ${width})`,
    ),
  )(context);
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
  bin,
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
  median: (context) => quantileOf(context, (value) => sql`MEDIAN(${value})`),
  percentile: (context) =>
    quantileOf(
      context,
      (value) => sql`QUANTILE_CONT(${value}, ${param(Number(context.call.options.p), "number")})`,
    ),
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
    // From 1e19 a double is a whole number (`roundLarge`).
    const large = roundLarge(
      value.sql,
      places,
      sql`CAST(ROUND(CAST(${text} AS DECIMAL(38, 0)), ${digits}) AS DOUBLE)`,
    );
    return {
      sql: sql`(CASE WHEN ABS(${value.sql}) < ${half} THEN CAST(0 AS DOUBLE) WHEN ABS(${value.sql}) < 0.1 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 37)), ${digits}) AS DOUBLE) WHEN ABS(${value.sql}) < 1e19 THEN CAST(ROUND(CAST(${text} AS DECIMAL(38, 18)), ${digits}) AS DOUBLE) ELSE ${large} END)`,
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

/** The type a time of the kind `value` holds is, as `TimeDialect.exactTime` reads it back. */
function timeTypeOf(value: Pick<Compiled, "time" | "databaseType">): string {
  const type = value.databaseType?.toUpperCase();
  if (type !== undefined) {
    if (/WITH TIME ZONE|^TIMESTAMPTZ|^TIMESTAMP_TZ/.test(type)) return "TIMESTAMPTZ";
    if (/^TIMESTAMP_NS\b/.test(type)) return "TIMESTAMP_NS";
    if (/^TIMESTAMP_MS\b/.test(type)) return "TIMESTAMP_MS";
    if (/^TIMESTAMP_S\b/.test(type)) return "TIMESTAMP_S";
    if (/^(?:TIMESTAMP|DATETIME)\b/.test(type)) return "TIMESTAMP";
  }
  if (value.time === "date") return "DATE";
  return value.time === "instant" ? "TIMESTAMPTZ" : "TIMESTAMP";
}

export const duckdb: Dialect = {
  id: "duckdb",
  displayName: "DuckDB",
  maxParams: 65_535,
  // Computes a subquery's columns once: no fence.
  fence: null,
  mergesSubqueries: false,
  maxStatementBytes: null,
  aggregateConflict: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  definite: null,
  freeOrder: null,
  session: {},
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text in code point order, compared character for character; case by the shared tables.
  departures: new Set(),
  functions,
  quoteIdentifier: quoteWith('"'),
  namesParams: true,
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
      case "list":
        return noList("DuckDB");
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
    readableWithinCalendar: true,
    // Microseconds (`TIMESTAMPTZ`) or nanoseconds (`TIMESTAMP_NS`); not `TIMESTAMP_MS` or `TIMESTAMP_S`.
    finerThanMilliseconds: (type) => !/^TIMESTAMP_(?:MS|S)\b/i.test(type),
    storedInstant: null,
    // As text in the session's zone, UTC (`driver.ts`), cast back to the value's own type, so
    // nanoseconds stay nanoseconds.
    exactTime: {
      write: (value) => sql`CAST(${value.sql} AS VARCHAR)`,
      read: (text, value) => sql`CAST(${param(text, "text")} AS ${raw(timeTypeOf(value))})`,
    },
    zoneRange: null,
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
    epochMilliseconds: (value) => sql`EPOCH_MS(DATE_TRUNC('milliseconds', ${value}))`,
    epochSeconds: (value) => sql`EPOCH(${value})`,
    now: () => raw("GET_CURRENT_TIMESTAMP()"),
    output: (value) => value,
  },
  orderKey: nullsLast,
  storedText,
  storedRead: (column, stored) => {
    if (stored.baseType === "float")
      return finiteRead(
        column,
        raw("CAST('-Infinity' AS DOUBLE)"),
        raw("CAST('Infinity' AS DOUBLE)"),
      );
    // A `DATE` of `infinity` or `-infinity` read as missing, as the driver hands it over, so it
    // sorts, groups, and compares as the person sees it; a range of two days needs no check.
    if (stored.baseType === "date" && stored.databaseType === "DATE") {
      const present = sql`ISFINITE(${column})`;
      return {
        sql: sql`(CASE WHEN ${present} THEN ${column} END)`,
        column,
        present,
        presentBetween: (from, to) => from !== undefined && to !== undefined,
      };
    }
    return undefined;
  },
  // DuckDB expands NULLIF into a CASE that copies its argument, out of sight
  // of the compiler's sharing (`share.ts`): nested, the copies multiply until
  // binding runs out of memory. So each value is written where it is used.
  finite: (value) => sql`(CASE WHEN ISFINITE(${value}) THEN ${value} END)`,
  overflow: "infinity",
  // One condition for a divisor of zero and one that is not finite.
  divide: (a, b) => {
    const cast = (value: Sql) => sql`CAST(${value} AS DOUBLE)`;
    const dividend = a.type === "float" ? a.sql : cast(a.sql);
    const divisor = b.type === "float" ? b.sql : cast(b.sql);
    return quotientOf(dividend, divisor, b, (value) => {
      const usable =
        b.nonFinite === true ? sql`ISFINITE(${value}) AND ${value} <> 0` : sql`${value} <> 0`;
      return sql`(CASE WHEN ${usable} THEN ${value} END)`;
    });
  },
  intDivide: (a, b) => sql`(${a} // ${b})`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(duckdb, translateFold, text, needle, where, caseSensitive),
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(duckdb, value),
  limit: limitClause,
  offset: offsetClause,
  keyTypes: DUCKDB_KEY_TYPES,
  // typeof binds to a constant before the join is planned. Use only
  // bound values for reported type names, including decimal parameters.
  keyGuard(left, right, field, key) {
    const name = (type: string | null) =>
      param(
        (type ?? "")
          .toUpperCase()
          .replace(/,\s+/g, ",")
          .replace(/^TIMESTAMPTZ$/, "TIMESTAMP WITH TIME ZONE"),
        "text",
      );
    return sql`(typeof(${left}) = ${name(field.databaseType)} AND typeof(${right}) = ${name(key.databaseType)})`;
  },
  // A filter on the target prevents an indexed time probe. Check
  // finiteness here so the default stored reader leaves the target bare.
  keyEquality: (left, right, field) =>
    field === "datetime" || field === "date"
      ? sql`((${left} = ${right}) AND ISFINITE(${left}))`
      : undefined,
  keyPresent(value, field, settings, side) {
    // Each accepted pair uses the same clock and precision. Filtering
    // only the reference keeps the target available for an indexed probe.
    if (side === "target" || (field.baseType !== "datetime" && field.baseType !== "date")) return;
    const storage = field.temporalStorage;
    if (storage === "epoch-ms" || storage === "epoch-seconds" || storage === "iso-text") return;
    const type = timeTypeOf({
      databaseType: field.databaseType ?? undefined,
      time: field.baseType === "date" ? "date" : "source-local",
    });
    // Every finite nanosecond timestamp fits the result calendar, and no other reads.
    if (type === "TIMESTAMP_NS") return sql`ISFINITE(${value})`;
    const zone =
      type === "DATE"
        ? settings.reportTimeZone
        : type === "TIMESTAMPTZ"
          ? "UTC"
          : settings.sourceTimeZone;
    const [first, last] = readableCalendar(zone);
    const unit = type === "DATE" ? 86_400_000 : type === "TIMESTAMP_S" ? 1000 : 1;
    const bound = (at: number) => {
      const iso = new Date(at).toISOString().replace(/^\+/, "");
      const text =
        type === "DATE"
          ? iso.slice(0, iso.indexOf("T"))
          : type === "TIMESTAMPTZ"
            ? iso
            : iso.slice(0, -1);
      return sql`CAST(${param(text, "text")} AS ${raw(type)})`;
    };
    const lower = bound(Math.ceil(first / unit) * unit);
    const upper = bound(Math.floor(last / unit) * unit);
    const end =
      type === "TIMESTAMPTZ" || type === "TIMESTAMP"
        ? sql`${value} < (${upper} + CAST(${param("1 millisecond", "text")} AS INTERVAL))`
        : sql`${value} <= ${upper}`;
    return sql`(${value} >= ${lower} AND ${end})`;
  },
  keyText: (left, right) => sql`${left} COLLATE "binary" = ${right} COLLATE "binary"`,
  textOrderTotal: true,
  // A blob compares by its bytes; a cast to text keeps a column's collation (`NOCASE`, `NFC`).
  textBytes: { order: (text) => sql`encode(CAST(${text} AS VARCHAR))` },
  // No order is free: a key's index serves lookups and joins, not order.
  // A limit with no order takes rows in the order they were inserted.
  mapError(error) {
    const message = String(errorField(error, "message") ?? "");
    if (/^INTERRUPT/i.test(message) || /interrupted/i.test(message))
      return engineError("query-cancelled", error);
    if (/^IO Error/i.test(message)) return engineError("datasource-unavailable", error);
    if (/^Out of Range Error/i.test(message)) return numberOverflow(error);
    return engineError("query-failed", error);
  },
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: true,
    dollarQuotes: true,
    identifierCase: "insensitive",
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    executableComments: false,
    placeholders: { question: true, dollarNumber: true, named: ["$"] },
  },
  defaultTemporalStorage: "local",
  nativeColumns: {
    reference: "qualified",
    key: asciiName,
    // A duplicate x takes the first free x_N. Consider any order of
    // these outputs: occupied suffixes can be taken by a duplicate,
    // which can in turn displace another name (x_1_1, for example).
    shadowed(keys) {
      const seen = new Set<string>();
      const duplicates: string[] = [];
      for (const key of keys) {
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
      }
      const next = new Map<string, number>();
      const shadowed = new Set<string>();
      for (const key of duplicates) {
        let suffix = next.get(key) ?? 1;
        while (seen.has(`${key}_${suffix}`)) {
          const occupied = `${key}_${suffix++}`;
          shadowed.add(occupied);
          duplicates.push(occupied);
        }
        next.set(key, suffix + 1);
      }
      return shadowed;
    },
    // A subquery adds suffixes to duplicate names. A top-level limit keeps them.
    describe: (text, dialect) => render(sql`(\n${text}\n) LIMIT 0`, dialect),
  },
  nativeTimes: [
    { pattern: /^TIMESTAMP(?:_NS)? WITH TIME ZONE$|^TIMESTAMPTZ$|^TIMESTAMP_TZ/, time: "instant" },
    { pattern: /^(?:TIMESTAMP|DATETIME)/, time: "source-local" },
  ],
};
