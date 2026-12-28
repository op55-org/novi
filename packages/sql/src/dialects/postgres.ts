import { RESULT_READERS } from "@novi/core";
import {
  binWriter,
  quantileOf,
  roundDigits,
  STANDARD_FUNCTIONS,
  varianceOf,
  widenedArithmetic,
} from "../compile/functions.ts";
import type { Compiled, Dialect, FunctionWriter, StoredRead, StoredText } from "../dialect.ts";
import { ident, join, param, raw, type Sql, sql } from "../sql.ts";
import {
  calendarPast,
  calendarPresent,
  countWithin,
  dateTrunc,
  doubleDivide,
  doubleQuotient,
  extractPart,
  finiteRead,
  ISO_LOCAL,
  ISO_ZONED,
  likeMatch,
  limitClause,
  NUMBER_GRAMMAR,
  namedColumns,
  noList,
  nullsLast,
  offsetClause,
  PAST_MILLISECONDS,
  plainOutput,
  quoted,
  quoteWith,
  RESULT_COUNTS,
  singleKeyOrder,
  sqlstateError,
  translateFold,
} from "./common.ts";
import { averageBySum, groupArithmetic } from "./doubles.ts";

/** PostgreSQL, and engines that speak its SQL. */

/** The milliseconds since 1970 read as a time: from PostgreSQL's first day, in 4714 BC, past which it fails. */
const COUNTS = [-210_866_803_200_000, RESULT_COUNTS[1]] as const;

/** The types of whole numbers, as the catalog and the driver name them. */
const WHOLE_TYPE = /^(?:smallint|integer|bigint|int[248])$/i;

/**
 * A count since 1970 within `COUNTS`. A `numeric` too near zero for a double
 * (`1e-400`), which fails where it is read as one, is zero.
 */
function counted(column: Sql, perSecond: 1 | 1000, databaseType: string | null | undefined): Sql {
  const held = countWithin(column, perSecond, COUNTS);
  return WHOLE_TYPE.test(databaseType ?? "")
    ? held
    : sql`(CASE WHEN ABS(${column}) < 1e-9 THEN 0 ELSE ${held} END)`;
}

const INFINITY = raw("CAST('Infinity' AS double precision)");
const NEGATIVE_INFINITY = raw("CAST('-Infinity' AS double precision)");

const zone = (name: string): Sql => param(name, "zone");

/**
 * A wall-clock time in `name` as an instant, by the rule of
 * `TimeDialect.fromLocal`, for a change of any size. PostgreSQL reads a
 * reading the zone skips with the offset before the change, as the rule
 * does, but one it shows twice as the second instant. The reading read
 * with the offset of a day before (`earlier`: the reading a day earlier,
 * read, and 24 hours on) is the first instant whenever it shows the
 * reading again; otherwise PostgreSQL's reading stands.
 */
function fromLocal(local: Sql, name: string): Sql {
  if (name === "UTC") return sql`(${local} AT TIME ZONE 'UTC')`;
  const at = zone(name);
  const earlier = sql`(((${local} - INTERVAL '1 day') AT TIME ZONE ${at}) + INTERVAL '24 hours')`;
  return sql`(CASE WHEN (${earlier} AT TIME ZONE ${at}) = ${local} THEN ${earlier} ELSE (${local} AT TIME ZONE ${at}) END)`;
}

/**
 * `TimeDialect.shownLocal`: PostgreSQL's own reading moves a skipped reading
 * past the change, as `fromLocal` does, and either of two instants shows a
 * reading shown twice.
 */
const shownLocal = (local: Sql, name: string): Sql =>
  sql`((${local} AT TIME ZONE ${zone(name)}) AT TIME ZONE ${zone(name)})`;

/**
 * A whole number as a `bigint`. PostgreSQL keeps arithmetic on `smallint`s
 * and `integer`s in their own type and fails past it; as a `bigint`, a
 * result fails only past 64 bits.
 */
const wide = (value: Compiled): Sql => sql`CAST(${value.sql} AS bigint)`;

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  ...groupArithmetic(widenedArithmetic(wide)),
  bin: binWriter(undefined, (value) => (value.type === "integer" ? wide(value) : value.sql)),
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
  // ß has no simple uppercase in Unicode's tables, and databases differ on it (PGlite makes
  // ẞ; PostgreSQL 17's built-in C.UTF-8 and macOS's libc locales keep ß): ẞ, as the shared
  // tables and every other engine make it.
  upper: (context) => ({
    sql: sql`REPLACE(UPPER(${(context.args[0] as Compiled).sql}), '\u00DF', '\u1E9E')`,
    type: "string",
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
  median: (context) =>
    quantileOf(context, (value) => sql`PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${value})`),
  percentile: (context) =>
    quantileOf(
      context,
      (value) =>
        sql`PERCENTILE_CONT(${param(Number(context.call.options.p), "number")}) WITHIN GROUP (ORDER BY ${value})`,
    ),
  // PostgreSQL's variance fails where its running sums leave the range.
  variance: (context) => varianceOf(context, (value) => sql`VAR_SAMP(${value})`, INFINITY),
  stddev: (context) => varianceOf(context, (value) => sql`STDDEV_SAMP(${value})`, INFINITY),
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

/** A `numeric` column's type, as `format_type` and the driver name it. */
const NUMERIC_TYPE = /^numeric(?:\(|$)/;

/**
 * A `numeric` column (`Dialect.storedRead`), read as it is stored. It may
 * hold not a number, and from PostgreSQL 14 the infinities, which its
 * driver hands over as missing (`collect.ts` of `@novi/connectors`), as a
 * double's are: the compiler makes such a value missing where it is used
 * (`StoredRead.nonFinite`, `Dialect.finite`), so it sorts, groups, and
 * compares as missing too. `SCALE` is missing exactly for those values, in
 * every version, so nothing names an infinity a version before 14 cannot
 * read. A comparison with a constant compares the column as stored and
 * leaves them out; equality with a constant, which is finite, needs nothing
 * beside it.
 */
function numericRead(column: Sql): StoredRead {
  const present = sql`(SCALE(${column}) IS NOT NULL)`;
  return {
    sql: column,
    column,
    nonFinite: true,
    equalsAsStored: true,
    key: "numeric",
    present,
    absent: sql`(SCALE(${column}) IS NULL)`,
    compare: (operator, constant) => {
      const compared = sql`${column} ${raw(operator)} ${constant.sql}`;
      return operator === "=" ? sql`(${compared})` : sql`(${compared} AND ${present})`;
    },
  };
}

/**
 * A `date` column (`Dialect.storedRead`): `infinity` and `-infinity` read
 * as missing, as its driver hands them over (`collect.ts` of
 * `@novi/connectors`), so a date sorts, groups, and compares as the person
 * sees it. A comparison of the stored column with a day (`TimeDialect.ordered`)
 * checks the day is finite beside it, and needs no check between two days.
 */
function dateRead(column: Sql): StoredRead {
  const present = sql`ISFINITE(${column})`;
  return {
    sql: sql`(CASE WHEN ${present} THEN ${column} END)`,
    column,
    present,
    presentBetween: (from, to) => from !== undefined && to !== undefined,
  };
}

/** PostgreSQL's text types, as `format_type` names them. */
const TEXT_TYPE = /^(?:text|character varying|"char"|name)(?:\(|$)/;
/** Types whose values are equal exactly when their text is. */
const SAME_AS_TEXT = /^(?:uuid|inet|cidr|macaddr|macaddr8)$/;
/** A UUID's text, as PostgreSQL writes it. */
const UUID_TEXT = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";

/**
 * PostgreSQL's types offered as text that are not text, read as `text`:
 * an enum sorts by its declaration, an address by its bits, `citext`
 * ignores case, and text functions and comparison with text refuse most
 * of them. `character(n)` is read without the spaces it is padded with,
 * as PostgreSQL compares it. Equality compares the stored column where
 * the text converts to it exactly (a UUID, guarded so other text is
 * unequal rather than an error, and `character(n)`).
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (TEXT_TYPE.test(databaseType)) return undefined;
  if (databaseType === "bpchar") {
    // A statement's `character(n)`, as the driver names it: its run shows it padded, so it is
    // read padded too (`CONCAT` writes a value as its type does; a cast to text drops the blanks).
    // Its widths may differ, and as stored it is equal to the same text without its blanks, so
    // it is compared as the text it reads as.
    return { sql: sql`(CASE WHEN ${column} IS NOT NULL THEN CONCAT(${column}) END)`, column };
  }
  // `inet`'s cast to text always writes the netmask; its value as read leaves out `/32`.
  const text = databaseType === "inet" ? sql`abbrev(${column})` : sql`CAST(${column} AS text)`;
  if (databaseType === "uuid") {
    const equals = (value: Sql) =>
      sql`(${column} = CAST(CASE WHEN ${value} ~ ${raw(UUID_TEXT)} THEN ${value} END AS uuid))`;
    return { sql: text, column, key: databaseType, equals };
  }
  if (/^character(?:\(|$)/.test(databaseType)) {
    // Text ending in a space is no column's text, though it equals one padded.
    const equals = (value: Sql) =>
      sql`(${column} = CAST(${value} AS bpchar) AND RIGHT(${value}, 1) <> ' ')`;
    return { sql: text, column, key: "bpchar", equals };
  }
  return { sql: text, column, key: SAME_AS_TEXT.test(databaseType) ? databaseType : undefined };
}

/** The type a time of the kind `value` holds is, as `TimeDialect.exactTime` reads it back. */
function timeTypeOf(value: Compiled): string {
  if (value.time === "date") return "date";
  if (value.time !== "instant") return "timestamp";
  return value.databaseType !== undefined &&
    /^timestamp(?:\s*\(\d+\))?(?: without time zone)?$/i.test(value.databaseType)
    ? "timestamp"
    : "timestamptz";
}

export const postgres: Dialect = {
  id: "postgres",
  displayName: "PostgreSQL",
  maxParams: 65_535,
  mergesSubqueries: false,
  maxStatementBytes: null,
  aggregateConflict: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  definite: null,
  session: {},
  // A subquery with an OFFSET is never pulled up into the query around it.
  fence: "OFFSET 0",
  maxInList: 65_535,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text in the database's collation; case by its character tables.
  departures: new Set(["text-order", "case"]),
  functions,
  quoteIdentifier: quoteWith('"'),
  namesParams: true,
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
      case "list":
        return noList("PostgreSQL");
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
          // Cut to milliseconds first: PostgreSQL's cast rounds to microseconds.
          const cut = sql`REGEXP_REPLACE(${column}, ${quoted(PAST_MILLISECONDS)}, '\\1')`;
          const reading = fromLocal(sql`CAST(${cut} AS timestamp)`, context.sourceZone);
          return {
            sql: sql`(CASE WHEN ${zoned} THEN CAST(${cut} AS timestamptz) WHEN ${local} THEN ${reading} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
          return {
            sql: sql`TO_TIMESTAMP(${counted(column, 1, context.databaseType)})`,
            time: "instant",
          };
        case "epoch-ms": {
          const count = counted(column, 1000, context.databaseType);
          return {
            // TO_TIMESTAMP takes a double, which past the year 2255 holds no whole number of
            // microseconds exactly: whole seconds, and the milliseconds left, each are.
            sql: WHOLE_TYPE.test(context.databaseType ?? "")
              ? sql`(TO_TIMESTAMP(${count} / 1000) + ${count} % 1000 * INTERVAL '1 millisecond')`
              : sql`TO_TIMESTAMP(${count} / 1000.0)`,
            time: "instant",
          };
        }
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    readableWithinCalendar: true,
    // Microseconds, unless the type names three digits or fewer (`timestamp(3) with time zone`).
    finerThanMilliseconds: (type) => !/\(\s*[0-3]\s*\)/.test(type),
    storedInstant: null,
    // As text in the session's style (ISO, in UTC, `driver.ts`), which reads back as the same value
    // of the same type: microseconds, `infinity`, and years before Christ included.
    exactTime: {
      write: (value) => sql`CAST(${value.sql} AS text)`,
      read: (text, value) => sql`CAST(${param(text, "text")} AS ${raw(timeTypeOf(value))})`,
    },
    zoneRange: null,
    toLocal: (instant, name) => sql`(${instant} AT TIME ZONE ${zone(name)})`,
    fromLocal,
    shownLocal,
    dateToLocal: (date) => sql`CAST(${date} AS timestamp)`,
    localToDate: (local) => sql`CAST(${local} AS date)`,
    truncate(local, unit, weekStart) {
      if (unit !== "week") return dateTrunc(unit, local);
      const back = sql`((CAST(EXTRACT(DOW FROM ${local}) AS integer) + 7 - ${weekStart}) % 7)`;
      return sql`(DATE_TRUNC('day', ${local}) - MAKE_INTERVAL(days => CAST(${back} AS integer)))`;
    },
    part: extractPart,
    addLocal: (local, amount, unit) =>
      sql`(${local} + MAKE_INTERVAL(${raw(unit === "day" ? "days" : "months")} => CAST(${amount} AS integer)))`,
    addMinutes: (instant, minutes) =>
      sql`(${instant} + MAKE_INTERVAL(mins => CAST(${minutes} AS integer)))`,
    epochMilliseconds: (value) => sql`CAST(FLOOR(EXTRACT(EPOCH FROM ${value}) * 1000) AS bigint)`,
    epochSeconds: (value) => sql`EXTRACT(EPOCH FROM ${value})`,
    now: () => raw("CURRENT_TIMESTAMP"),
    output: (value) => value,
  },
  orderKey: nullsLast,
  storedText,
  storedRead: (column, stored) => {
    if (stored.baseType === "float") return finiteRead(column, NEGATIVE_INFINITY, INFINITY);
    if (stored.baseType === "decimal" && NUMERIC_TYPE.test(stored.databaseType ?? ""))
      return numericRead(column);
    if (stored.baseType === "date" && stored.databaseType === "date") return dateRead(column);
    return undefined;
  },
  // A value less itself is zero exactly where it is finite, for a double and a `numeric` alike:
  // a `numeric` past a double's range compared with a double's infinity would fail.
  finite: (value) => sql`(CASE WHEN ${value} - ${value} = 0 THEN ${value} END)`,
  overflow: "error",
  double: (value) => sql`CAST(${value} AS double precision)`,
  // PostgreSQL's own average of doubles fails where the squares it keeps leave the range.
  expansions: { avg: averageBySum },
  divide: (a, b) => doubleDivide(postgres, a, b),
  quotient: doubleQuotient,
  intDivide: (a, b) => sql`DIV(${a}, ${b})`,
  truncate: (value) => sql`TRUNC(${value})`,
  toInteger: (value) => sql`CAST(${value} AS integer)`,
  textMatch: (text, needle, where, caseSensitive) =>
    likeMatch(postgres, translateFold, text, needle, where, caseSensitive),
  joinText: (parts) => sql`(${join(parts, " || ")})`,
  output: (value) => plainOutput(postgres, value),
  limit: limitClause,
  offset: offsetClause,
  keyTypes: [
    { baseType: "float", pattern: "double precision|float8", group: "double" },
    {
      baseType: "integer",
      keepsKeyOnTransfer: true,
      pattern: "smallint|integer|bigint|int[248]",
      group: "number",
    },
    {
      baseType: "decimal",
      pattern: "(?:numeric|decimal)(?:\\(\\d+,\\s*-?\\d+\\))?",
      group: "number",
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: true,
      pattern: "text|(?:character varying|varchar)(?:\\(\\d+\\))?",
      group: "text",
      text: true,
      losesKeyOnGrouping: "collation",
    },
    { baseType: "string", keepsKeyOnTransfer: true, pattern: "uuid", group: "uuid" },
    { baseType: "binary", pattern: "bytea", group: "bytes" },
    { baseType: "time", pattern: "time(?:\\(\\d\\))?(?: without time zone)?", group: "time" },
    {
      baseType: "datetime",
      pattern: "timestamp(?:\\(\\d\\))?(?: without time zone)?",
      group: "local",
    },
    {
      baseType: "datetime",
      pattern: "timestamptz|timestamp(?:\\(\\d\\))? with time zone",
      group: "instant",
    },
    { baseType: "date", keepsKeyOnTransfer: true, pattern: "date", group: "day" },
    { baseType: "boolean", keepsKeyOnTransfer: true, pattern: "bool|boolean", group: "flag" },
  ],
  keyPresent(value, field, settings, side) {
    const base = field.baseType;
    const storage = field.temporalStorage;
    if (storage === "iso-text")
      return sql`${postgres.time.read(value, storage, { type: base === "date" ? "date" : "datetime", sourceZone: settings.sourceTimeZone }).sql} IS NOT NULL`;
    if (storage === "epoch-ms" || storage === "epoch-seconds") {
      // TO_TIMESTAMP takes double precision seconds. A decimal just
      // beyond the last millisecond can round to that very instant.
      if (base === "decimal") {
        const perSecond = storage === "epoch-ms" ? 1000 : 1;
        const count = counted(value, perSecond, field.databaseType);
        const seconds = perSecond === 1000 ? sql`${count} / 1000.0` : count;
        const end = param(RESULT_READERS.EPOCH_LIMIT / 1000, "number");
        const first = param(COUNTS[0] / 1000, "number");
        return sql`(CAST(${seconds} AS double precision) BETWEEN ${first} AND ${end})`;
      }
      const [first, end] = [COUNTS[0], RESULT_READERS.EPOCH_LIMIT].map((at) =>
        param(at / (storage === "epoch-ms" ? 1 : 1000), "integer"),
      );
      return sql`(${value} BETWEEN ${first as Sql} AND ${end as Sql})`;
    }
    if (field.baseType === "decimal") {
      // With bounded precision both length and magnitude fit. The
      // stored reader already rules out its non-finite sentinels.
      const fixed = /\((\d+),\s*(-?\d+)\)/.exec(field.databaseType ?? "");
      if (fixed) {
        const digits = Number(fixed[1]),
          scale = Number(fixed[2]);
        const whole = Math.max(digits - scale, 1);
        if (whole < 309 && whole + Math.max(0, scale) + 2 <= RESULT_READERS.MAX_NUMBER_TEXT) return;
      }
      // PostgreSQL retains trailing zeroes even for numerically equal
      // values. Check each printed length and the first integer that
      // rounds to infinity in a binary64 result (half an ulp past MAX).
      const overflow = param(String(BigInt(Number.MAX_VALUE) + (1n << 970n)), "text");
      return sql`(LENGTH(CAST(${value} AS text)) <= ${param(RESULT_READERS.MAX_NUMBER_TEXT, "integer")} AND ABS(${value}) < CAST(${overflow} AS numeric))`;
    }
    const within = calendarPresent(value, field, settings, side);
    // `-infinity` lies before every bound and reads as missing. A key equal
    // to one is ruled out by `keyEquality`, and a date is read without it (`dateRead`).
    return within !== undefined && base === "datetime" && side === "reference"
      ? sql`(ISFINITE(${value}) AND ${within})`
      : within;
  },
  // A B-tree gives a time in order, from `-infinity`, the one blank value
  // before those that read, to the ones past the calendar and `infinity`.
  keyAbsent(value, field, settings) {
    const past = calendarPast(value, field, settings);
    return past && sql`(${value} IS NULL OR ${value} = '-infinity' OR ${past})`;
  },
  // Check numeric promotions against the bound types. The table's row
  // type gives the referencing column's type without reading a row. The
  // condition then depends only on the target, so a left join can still
  // merge in index order. A native output has its own run-time check.
  keyGuard(left, right, field, key, origin) {
    const numeric = (column: Sql, kind: typeof field.baseType) => {
      switch (kind) {
        case "integer":
          return sql`pg_catalog.pg_typeof(${column}) IN ('pg_catalog.int2'::regtype, 'pg_catalog.int4'::regtype, 'pg_catalog.int8'::regtype)`;
        case "decimal":
          return sql`pg_catalog.pg_typeof(${column}) = 'pg_catalog.numeric'::regtype`;
        case "float":
          return sql`pg_catalog.pg_typeof(${column}) = 'pg_catalog.float8'::regtype`;
        default:
          return undefined;
      }
    };
    const b = numeric(right, key.baseType);
    if (!b) return;
    // A conversion between integer and numeric can require a hash join.
    // A single filter referencing both inputs checks just the matching
    // candidates instead of every row of a large target.
    if (field.baseType !== key.baseType) {
      const a = numeric(left, field.baseType);
      return a ? sql`CASE WHEN ${a} AND ${b} THEN TRUE ELSE FALSE END` : undefined;
    }
    const ref = origin?.schema
      ? sql`(NULL::${ident(origin.schema)}.${ident(origin.table)}).${ident(origin.column)}`
      : left;
    const a = numeric(ref, field.baseType);
    return a ? sql`CASE WHEN ${a} AND ${b} THEN ${right} IS NOT NULL ELSE FALSE END` : undefined;
  },
  // PostgreSQL promotes the integer to numeric even when it is the indexed
  // side. Cast only values the integer can hold, on the referencing side.
  keyEquality: (left, right, field, key) => {
    if (field === "decimal" && key === "integer")
      return sql`CASE WHEN ${left} BETWEEN -9223372036854775808 AND 9223372036854775807 AND TRUNC(${left}) = ${left} THEN CAST(${left} AS BIGINT) END = ${right}`;
    if (field === "datetime") return sql`((${left} = ${right}) AND ISFINITE(${right}))`;
    return undefined;
  },
  // All predefined collations are deterministic (Collation Support,
  // Nondeterministic Collations). Explicit default overrides both columns'
  // own orders, breaks ties by bytes and serves a default B-tree.
  keyText: (field, key) => sql`${field} COLLATE "pg_catalog"."default" = ${key}`,
  textOrderTotal: true,
  // "C" compares bytes, past `citext`'s folding and a nondeterministic collation's equality, once
  // the value is text: which drops a `char(n)`'s trailing blanks, so a place holds the text.
  textBytes: {
    order: (text) => sql`CAST(${text} AS TEXT) COLLATE "C"`,
    text: (value) => sql`CAST(${value} AS TEXT)`,
  },
  // A primary key has a B-tree index, which gives the first rows in its
  // order without reading the rest ("Indexes and ORDER BY").
  freeOrder: singleKeyOrder,
  // `DISTINCT` hashes or sorts every row before the first value comes out,
  // but where an index of the column gives the values in order.
  valuesLook: 50_000,
  mapError: (error) =>
    sqlstateError(error, (message) =>
      /timeout/i.test(message) ? "query-timeout" : "query-cancelled",
    ),
  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: true,
    dollarQuotes: true,
    identifierCase: "lower",
    identifiers: ['"'],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    executableComments: false,
    placeholders: { question: false, dollarNumber: true, named: [] },
  },
  defaultTemporalStorage: "instant",
  nativeColumns: {
    ...namedColumns,
    again: "NOT MATERIALIZED",
    compatible: (type, before, after) =>
      type === "integer" && /^int[248]$/.test(before) && /^int[248]$/.test(after),
  },
  nativeTimes: [
    { pattern: /^timestamptz$/, time: "instant" },
    { pattern: /^timestamp$/, time: "source-local" },
  ],
};
