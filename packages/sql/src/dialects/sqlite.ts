import type { TimeUnit } from "@novi/core";
import { formatLocal, parseIsoText, RESULT_READERS, SQLITE_FUNCTIONS } from "@novi/core";
import { binWriter, likePattern, roundDigits, STANDARD_FUNCTIONS } from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  KindsTable,
  StoredFacts,
  StoredRead,
  StoredText,
} from "../dialect.ts";
import { ident, join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  asciiName,
  countWithin,
  describeSelect,
  divisionOperands,
  doubleHolds,
  engineError,
  errorField,
  finiteRead,
  fitsInt64,
  limitClause,
  nullsLast,
  numberOverflow,
  offsetClause,
  plainOutput,
  quoteWith,
  quotientOf,
  scaleOf,
  singleKeyOrder,
  spaced,
} from "./common.ts";

/**
 * SQLite. It has no time zones, so instants are epoch milliseconds and
 * wall-clock times are text (`YYYY-MM-DD HH:MM:SS.sss`). In UTC time is done
 * with SQLite's own date functions; in another zone, and wherever SQLite's
 * own functions mean something else than other engines' (case folding,
 * reading numbers and ISO text, rounding, variance), the dialect calls
 * functions registered on the connection: `SQLITE_FUNCTIONS` of
 * `@novi/core`, which the SQLite driver registers.
 */

/** The text form of wall-clock times, which sorts as it reads. */
const CLOCK = "'%Y-%m-%d %H:%M:%f'";

const clock = (value: Sql, ...modifiers: Sql[]): Sql =>
  sql`STRFTIME(${raw(CLOCK)}, ${join([value, ...modifiers], ", ")})`;

const epochChecks = { "epoch-ms": "epoch-ms", "epoch-seconds": "epoch-seconds" };
const epochKey = {
  // The reader's multiplication can round an integral number of
  // milliseconds out of a fraction. Require whole stored counts.
  project: (shown: Sql, stored: Sql) =>
    sql`CASE WHEN ${stored} IS NULL OR TYPEOF(${stored})=${param("integer", "text")} THEN ${shown} ELSE ZEROBLOB(${param(0, "integer")}) END`,
  accepts: (value: unknown) =>
    (typeof value === "number" || typeof value === "bigint") &&
    Number.isSafeInteger(Number(value)) &&
    Math.abs(Number(value)) <= RESULT_READERS.EPOCH_LIMIT,
};

function checkedText(value: Sql) {
  return sql`CASE WHEN CAST(NOVI_KEY_TEXT(${value}) AS BLOB) IS CAST(${value} AS BLOB) THEN ${value} ELSE ZEROBLOB(${param(0, "integer")}) END`;
}

// Separator, precision and zone are part of the key. With those fixed
// the instant identifies the original text, except at a skipped hour.
function isoKey(value: unknown, sourceZone: string) {
  if (typeof value !== "string") return false;
  const parts = /^\d{4}-\d\d-\d\d([T ])\d\d:\d\d:\d\d(?:\.(\d{1,3}))?(Z|[+-]\d\d:\d\d)?$/.exec(
    value,
  );
  if (!parts) return false;
  const instant = parseIsoText(value, sourceZone);
  if (instant === null) return false;
  const [, separator, fraction = "", zone] = parts;
  if (
    !zone &&
    formatLocal(instant, sourceZone) !==
      `${value.slice(0, 19).replace(" ", "T")}.${fraction.padEnd(3, "0")}`
  )
    return false;
  return {
    value: instant,
    spelling: `${separator}${fraction.length}:${zone ?? `local:${sourceZone}`}`,
  };
}

/** The milliseconds since 1970 a result shows, from the first to before the second. */
const COUNTS = [-RESULT_READERS.EPOCH_LIMIT, RESULT_READERS.EPOCH_LIMIT + 1] as const;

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
 * Whole-number arithmetic through Novi's own functions (`novi_add` and the
 * others in `@novi/core`'s SQLite functions), which fail past 64 bits:
 * SQLite's own operators turn such a result into a double without a word.
 * Other numbers keep SQLite's operators.
 */
const checked = {
  "+": "NOVI_ADD",
  "-": "NOVI_SUB",
  "*": "NOVI_MUL",
} as const;

const minus = (left: Sql, right: Sql): Sql => sql`NOVI_SUB(${left}, ${right})`;

/** `operator` over `values`, checked where every value is a whole number. */
function arithmetic(operator: keyof typeof checked, values: readonly Compiled[]): Sql {
  if (!values.every((value) => value.type === "integer")) {
    return sql`(${join(
      values.map((value) => value.sql),
      ` ${operator} `,
    )})`;
  }
  const [head, ...rest] = values.map((value) => value.sql) as [Sql, ...Sql[]];
  return rest.reduce((total, next) => sql`${raw(checked[operator])}(${total}, ${next})`, head);
}

const functions: Record<string, FunctionWriter> = {
  ...STANDARD_FUNCTIONS,
  "+": (context) => ({ sql: arithmetic("+", context.args), type: context.call.type }),
  "*": (context) => ({ sql: arithmetic("*", context.args), type: context.call.type }),
  "-": (context) => {
    const [value, other] = context.args as [Compiled, Compiled | undefined];
    if (other !== undefined) {
      return { sql: arithmetic("-", context.args), type: context.call.type };
    }
    const negated = value.type === "integer" ? sql`NOVI_NEG(${value.sql})` : sql`(- ${value.sql})`;
    return { sql: negated, type: context.call.type };
  },
  // SQLite's `%` makes a fractional number whole first, so only whole numbers are binned by it.
  bin: binWriter(
    (left, right) => minus(left, right),
    undefined,
    (number) => number.type === "integer",
  ),
  concat: (context) => ({
    sql: sql`(${join(
      context.args.map((arg) => sql`COALESCE(${arg.sql}, '')`),
      " || ",
    )})`,
    type: "string",
  }),
  "to-number": (context) => ({
    sql: sql`NOVI_TO_NUMBER(${(context.args[0] as Compiled).sql})`,
    type: "float",
  }),
  // SQLite's own LOWER and UPPER change ASCII letters only.
  lower: (context) => ({
    sql: sql`NOVI_LOWER(${(context.args[0] as Compiled).sql})`,
    type: "string",
  }),
  upper: (context) => ({
    sql: sql`NOVI_UPPER(${(context.args[0] as Compiled).sql})`,
    type: "string",
  }),
  round: (context) => {
    const [value] = context.args as [Compiled];
    return {
      sql: sql`NOVI_ROUND(${value.sql}, ${raw(String(roundDigits(context)))})`,
      type: context.call.type,
    };
  },
  variance: (context) => ({
    sql: sql`NOVI_VAR_SAMP(${(context.args[0] as Compiled).sql})`,
    type: "float",
  }),
  stddev: (context) => ({
    sql: sql`NOVI_STDDEV_SAMP(${(context.args[0] as Compiled).sql})`,
    type: "float",
  }),
};

/** Text with the connection's case folding, for matching that ignores case. */
const fold = (text: Sql): Sql => sql`NOVI_FOLD(${text})`;

// Unary + strips affinity without changing the stored value. The first
// comparison serves the index: equal storage values already agree under
// the common affinity, and SQLite compares integers to reals numerically.
function storedEquality(field: Sql, key: Sql): Sql {
  return sql`((${field} COLLATE BINARY = ${key}) AND (+${field} COLLATE BINARY = +${key}))`;
}

/**
 * A column of text whose declared type has not text's affinity (`STRING`,
 * `UUID`, any other name SQLite does not know): it keeps a number as one, `7`
 * written as text included. Every use reads the text that is shown. The
 * stored column cannot answer for it: with a number's affinity it equals
 * `07`, and with none it does not equal `7`.
 */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (/CHAR|CLOB|TEXT/i.test(databaseType)) return undefined;
  const text = sql`CASE WHEN TYPEOF(${column}) IN ('integer', 'real') THEN NOVI_NUMBER_TEXT(${column}) ELSE ${column} END`;
  return { sql: text, column };
}

/**
 * A column of numbers. SQLite keeps a blank cell in one as the text it is,
 * whatever type the column declares, and its operators read that text as a
 * number: an average counts it as zero, and it sorts above every number. A
 * blank is missing instead, before anything is computed from it: under
 * `RTRIM`, which leaves trailing spaces out of a comparison, text of spaces
 * alone equals the empty text. It is read once for each row, by SQLite's
 * own function. Any other text is left as it is. Text sorts above every number, so a comparison
 * with a constant is a range of the stored column, which an index serves.
 * 9e999 is infinity to SQLite; it stores not a number as missing, and
 * arithmetic that would make one gives missing.
 */
function storedNumber(column: Sql, stored: StoredFacts): StoredRead | undefined {
  const finite =
    stored.baseType === "float" ? finiteRead(column, raw("-9e999"), raw("9e999")) : undefined;
  if (
    stored.complete ||
    (!finite && stored.baseType !== "integer" && stored.baseType !== "decimal")
  )
    return finite;
  const present = sql`(${column} <> '' COLLATE RTRIM)`;
  const read = sql`NULLIF(${column} COLLATE RTRIM, '')`;
  if (finite) return { ...finite, sql: read };
  return {
    sql: read,
    column,
    equalsAsStored: true,
    key: "number",
    present,
    absent: sql`(${column} IS NULL OR (${column} >= '' AND ${column} = '' COLLATE RTRIM))`,
    compare: (operator, constant) => {
      const compared = sql`(${column} ${raw(operator)} ${constant.sql})`;
      return operator === ">" || operator === ">=" ? sql`(${compared} AND ${present})` : compared;
    },
  };
}

/** The names a row's own identifier goes by, each only where no column of the table takes it. */
const ROW_IDS = ["rowid", "_rowid_", "oid"];

/**
 * What follows a table in `FROM` for its rows to come in an order no index
 * changes, whichever holds all the columns read: the order the table is
 * kept in, or its key's where every name of the row's identifier is a
 * column's. A view has no order but its own.
 */
function ownOrder(table: KindsTable): Sql {
  if (table.kind === "view") return sql``;
  const taken = new Set(table.columns.map((column) => asciiName(column.name)));
  const rowId = ROW_IDS.find((name) => !taken.has(name));
  const key = table.columns.flatMap((column) => (column.primaryKey ? [column.name] : []));
  const by = table.sortKey.length
    ? table.sortKey.map(ident)
    : rowId !== undefined
      ? [raw(rowId)]
      : key.map(ident);
  return by.length ? sql` ORDER BY ${join(by, ", ")}` : sql` NOT INDEXED`;
}

export const sqlite: Dialect = {
  id: "sqlite",
  displayName: "SQLite",
  maxParams: 32_766,
  mergesSubqueries: false,
  maxStatementBytes: null,
  aggregateConflict: null,
  orderByOutputs: "alias",
  orderByInputs: "select",
  definite: null,
  // The query flattener leaves a subquery with an OFFSET alone.
  fence: "LIMIT -1 OFFSET 0",
  maxInList: 32_766,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text in byte order; case by core's tables (`novi_lower`, `novi_upper`, `novi_fold`).
  departures: new Set(),
  functions,
  session: {
    functions: [
      ...Object.keys(SQLITE_FUNCTIONS.scalar),
      ...Object.keys(SQLITE_FUNCTIONS.aggregate),
    ],
  },
  quoteIdentifier: quoteWith('"'),
  // A `DECIMAL` column holds whole numbers of 64 bits and doubles.
  doubleDecimals: true,
  // `?N` names the parameter, so one value can be written twice.
  namesParams: true,
  bind(index, value, type) {
    const placeholder = `?${index}`;
    switch (type) {
      case "boolean":
        return { text: placeholder, value: value === true ? 1 : value === false ? 0 : value };
      case "local":
        return { text: placeholder, value: spaced(String(value)) };
      case "exact": {
        // SQLite's integers hold 64 bits; its other numbers are doubles. Its
        // cast saturates a whole number past 64 bits, so such a number is
        // bound as the double that holds it exactly, or refused.
        const text = String(value);
        if (scaleOf(text) === 0 && fitsInt64(text))
          return { text: `CAST(${placeholder} AS INTEGER)`, value };
        const whole = scaleOf(text) === 0;
        const exact = whole ? BigInt(Number(text)) === BigInt(text) : doubleHolds(text);
        if (!exact) {
          throw numberOutOfRange(
            "SQLite",
            text,
            whole
              ? "whole numbers from -9223372036854775808 to 9223372036854775807, and doubles"
              : "numbers with a fraction as doubles, to about 15 significant digits",
          );
        }
        return { text: placeholder, value: Number(text) };
      }
      default:
        return { text: placeholder, value };
    }
  },
  time: {
    read(column, storage, context) {
      switch (storage) {
        case "instant":
          return { sql: milliseconds(sql`UNIXEPOCH(${column}, 'subsec')`), time: "instant" };
        case "local":
          return { sql: clock(column), time: "source-local" };
        case "iso-text":
          return context.type === "date"
            ? { sql: sql`NOVI_ISO_DAY(${column})`, time: "date" }
            : {
                sql: sql`NOVI_ISO_INSTANT(${column}, ${param(context.sourceZone, "zone")})`,
                time: "instant",
              };
        case "date":
          return { sql: column, time: "date" };
        case "epoch-seconds":
        case "epoch-ms": {
          // Multiplication reads arbitrary text as zero. Passing text
          // through unchanged lets the collector read it as an ISO date.
          // A count past the result's calendar is missing here, not only where it is shown, so
          // it sorts with the missing; a fraction is cut to the millisecond shown, before 1970
          // too, so a comparison finds it there.
          const held = countWithin(column, storage === "epoch-ms" ? 1000 : 1, COUNTS);
          const epoch = storage === "epoch-ms" ? held : sql`${held} * ${param(1000, "integer")}`;
          return {
            sql: sql`CASE WHEN TYPEOF(${column}) IN (${param("integer", "text")}, ${param("real", "text")}) THEN FLOOR(${epoch}) END`,
            time: "instant",
          };
        }
      }
    },
    // Instants and wall-clock times are text in SQLite, which sorts as its
    // time only when every value is written alike; they are converted.
    ordered: new Set(["date", "epoch-seconds", "epoch-ms"]),
    // No instant is compared as stored (`ordered`).
    finerThanMilliseconds: null,
    storedInstant: null,
    // An instant is a number of milliseconds, which travels as the shortest text that reads back
    // as it; a wall-clock time or a day is text already.
    exactTime: {
      write: (value) => value.sql,
      read: (text, value) =>
        value.time === "instant" && Number.isFinite(Number(text))
          ? param(Number(text), "number")
          : param(text, "text"),
    },
    zoneRange: null,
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
        // Back to the quarter's first month from the first of the month, so no day overflows.
        const back = sql`((${integer(sql`STRFTIME('%m', ${local})`)} - 1) % 3)`;
        return sql`STRFTIME('%Y-%m-%d 00:00:00.000', ${local}, 'start of month', (CAST(-${back} AS TEXT) || ' months'))`;
      }
      if (unit === "week") {
        const back = sql`((${integer(sql`STRFTIME('%w', ${local})`)} + 7 - ${weekStart}) % 7)`;
        return sql`STRFTIME('%Y-%m-%d 00:00:00.000', ${local}, (CAST(-${back} AS TEXT) || ' days'))`;
      }
      return sql`STRFTIME(${word(TRUNC_FORMATS, unit)}, ${local})`;
    },
    part: (local, part) => {
      const value = integer(sql`STRFTIME(${word(PARTS, part)}, ${local})`);
      return part === "quarter" ? sql`((${value} + 2) / 3)` : value;
    },
    // A missing amount makes the modifier, and so the result, missing.
    addLocal: (local, amount, unit) =>
      unit === "month"
        ? clock(local, sql`(CAST(${amount} AS TEXT) || ' months')`, raw("'floor'"))
        : clock(local, sql`(CAST(${amount} AS TEXT) || ' days')`),
    // In a named zone, one call to Novi's function in place of the two it
    // would make around SQLite's own; on UTC's clock SQLite's own suffice.
    moveInstant: (instant, amount, unit, zone) =>
      zone === "UTC"
        ? undefined
        : sql`NOVI_MOVE_LOCAL(${instant}, ${amount}, ${raw(`'${unit}'`)}, ${param(zone, "zone")})`,
    addMinutes: (instant, minutes) => sql`(${instant} + ${minutes} * 60000)`,
    epochMilliseconds: (value) => sql`CAST(FLOOR(${value}) AS INTEGER)`,
    epochSeconds: (value, kind) =>
      kind === "instant" ? sql`(${value} / 1000.0)` : sql`UNIXEPOCH(${value}, 'subsec')`,
    now: () => milliseconds(raw("UNIXEPOCH('now', 'subsec')")),
    output: (value) => value,
  },
  orderKey: nullsLast,
  storedText,
  isBytes: (column) => sql`(TYPEOF(${column}) = 'blob')`,
  readKinds(table, columns, rows) {
    // The greatest of its values' ranks is what the column holds. The whole of a text says
    // whether it is blank.
    const kinds = columns.map((name) => {
      const column = ident(name);
      return sql`CASE MAX(CASE TYPEOF(${column}) WHEN 'null' THEN 0 WHEN 'blob' THEN 1 WHEN 'text' THEN CASE WHEN TRIM(${column}) = '' THEN 0 ELSE 3 END ELSE 2 END) WHEN 3 THEN 'text' WHEN 2 THEN 'number' WHEN 1 THEN 'binary' END`;
    });
    return sql`SELECT ${join(kinds, ", ")} FROM (SELECT ${join(columns.map(ident), ", ")} FROM ${ident(table.name)}${ownOrder(table)} LIMIT ${raw(String(rows))})`;
  },
  storedRead: storedNumber,
  finite: (value) => sql`NULLIF(NULLIF(${value}, 9e999), -9e999)`,
  overflow: "infinity",
  divide: (a, b) => {
    const [dividend, divisor] = divisionOperands(
      sqlite,
      (value) => sql`CAST(${value} AS REAL)`,
      a,
      b,
    );
    return quotientOf(dividend, divisor, b, (value) => sql`NULLIF(${value}, 0)`);
  },
  intDivide: (a, b) => sql`(CAST(${a} AS INTEGER) / CAST(${b} AS INTEGER))`,
  truncate: (value) => sql`CAST(${value} AS INTEGER)`,
  toInteger: (value) => sql`CAST(${value} AS INTEGER)`,
  textMatch(text, needle, where, caseSensitive) {
    if (!caseSensitive) {
      return sql`(${fold(text)} LIKE ${fold(likePattern(needle, where, sqlite))} ESCAPE '!')`;
    }
    // LIKE ignores ASCII case in SQLite; match exact text instead.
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
  offset: offsetClause,
  transferChecks: {
    "epoch-ms": epochKey,
    "epoch-seconds": epochKey,
    "iso-instant": {
      project: (_, stored) => checkedText(stored),
      accepts: isoKey,
    },
    "whole-numbers": {
      accepts: (value) =>
        typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)),
    },
    flag: { accepts: (value) => value === 0 || value === 1 || value === 0n || value === 1n },
    text: {
      // node:sqlite replaces malformed UTF-8 and reads only up to a
      // zero byte. A round trip through the driver must preserve all
      // bytes. Send a non-text value on failure so the check rejects it.
      project: checkedText,
      accepts: (value) => typeof value === "string",
    },
    "calendar-day": {
      // The displayed day has already lost any time of day.
      project: (_, stored) => checkedText(stored),
      accepts: (value) => {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:[T ]00:00:00)?$/.test(value))
          return false;
        const day = value.slice(0, 10);
        return parseIsoText(day, "UTC") !== null && { value: day, spelling: value.slice(10) };
      },
    },
  },
  keyTypes: [
    { baseType: "float", pattern: "REAL|DOUBLE|DOUBLE PRECISION|FLOAT", group: "double" },
    {
      baseType: "integer",
      keepsKeyOnTransfer: "whole-numbers",
      timeChecks: epochChecks,
      pattern: ".*INT.*",
      group: "whole",
    },
    {
      baseType: "string",
      keepsKeyOnTransfer: "text",
      timeChecks: { "iso-text": "iso-instant" },
      pattern: ".*(?:CHAR|TEXT|CLOB).*",
      group: "text",
      text: true,
      losesKeyOnGrouping: "collation",
    },
    {
      baseType: "boolean",
      keepsKeyOnTransfer: "flag",
      pattern: "BOOLEAN|BOOL|INTEGER",
      group: "flag",
      losesKeyOnGrouping: true,
    },
    {
      baseType: "date",
      keepsKeyOnTransfer: "calendar-day",
      pattern: "TEXT",
      group: "day",
      losesKeyOnGrouping: true,
    },
    // ISO text can contain a time after its date. A day groups all of those readings.
    {
      baseType: "date",
      keepsKeyOnTransfer: "calendar-day",
      pattern: "DATE",
      timeChecks: epochChecks,
      group: "day",
      losesKeyOnGrouping: true,
    },
    {
      baseType: "datetime",
      pattern: "DATETIME|TIMESTAMP",
      group: "datetime",
      timeChecks: { ...epochChecks, "iso-text": "iso-instant" },
      losesKeyOnGrouping: true,
    },
  ],
  keyText: storedEquality,
  keyPresent: (
    value,
    field,
    { sourceTimeZone: sourceZone, reportTimeZone: reportZone },
    side,
    reference,
  ) => {
    const base = field.baseType;
    // SQLite passes a text to a JS function only up to its first NUL.
    // A valid prefix is not evidence about the rest of the value.
    const zero = param(0, "integer");
    const whole = sql`INSTR(${value}, CHAR(${zero})) = ${zero}`;
    // Native outputs have no field storage. The driver hands them and
    // unconverted calendar days directly to the result reader.
    const day =
      field.temporalStorage === "date" || (base === "date" && field.temporalStorage == null);
    if (day || (base === "datetime" && field.temporalStorage === undefined)) {
      const read = sql`(${whole} AND NOVI_READ_TIME(${value}, ${param(day ? "date" : "source-local", "text")}, ${param(day ? reportZone : sourceZone, "zone")}) IS NOT NULL)`;
      // DATE emits a four-digit calendar day. A byte-identical day is
      // always readable. Leave the other spellings to the result reader.
      return day ? sql`(DATE(${value}) = +${value} COLLATE BINARY OR ${read})` : read;
    }
    const storage =
      field.temporalStorage ?? (base === "datetime" ? sqlite.defaultTemporalStorage : null);
    if (storage) {
      const read = sqlite.time.read(value, storage, {
        type: base === "date" ? "date" : "datetime",
        sourceZone,
      });
      if (storage === "epoch-ms" || storage === "epoch-seconds") {
        return sql`(${read.sql} IS NOT NULL)`;
      }
      return sql`${read.sql} IS NOT NULL`;
    }
    if (base === "boolean") return sql`(${whole} AND NOVI_READ_FLAG(${value}) IS NOT NULL)`;
    // With affinity removed, equal numbers are either both finite or
    // both non-finite. Equal texts have identical bytes. One plain integer
    // reader therefore proves both values and keeps the target index bare.
    if (
      side === "target" &&
      base === "integer" &&
      reference?.baseType === base &&
      !reference.temporalStorage
    )
      return;
    // Keep the common integer path inside SQLite. A declared type says
    // nothing about a particular row's storage class.
    if (base === "integer" || base === "float")
      return sql`(TYPEOF(${value}) = ${param("integer", "text")} OR (${whole} AND NOVI_READ_NUMBER(${value}) IS NOT NULL))`;
  },
  keyEquality: (field, key, base) => {
    const equal = storedEquality(field, key);
    return base === "float" ? sql`(${equal} AND (${key} > -9e999 AND ${key} < 9e999))` : equal;
  },
  textOrderTotal: true,
  // `BINARY` compares the bytes of the text, whatever the column's collation (`NOCASE`, `RTRIM`).
  textBytes: { order: (text) => sql`CAST(${text} AS TEXT) COLLATE BINARY` },
  // A rowid table is kept in rowid order, which an integer primary key is,
  // and any other key has an index; SQLite reads either in order and drops
  // the sort ("Sorting By Rowid", the query planner's documentation).
  freeOrder: singleKeyOrder,
  mapError(error) {
    // SQLite's own SUM and Novi's whole-number functions say so past 64 bits.
    if (/integer overflow/i.test(String(errorField(error, "message") ?? ""))) {
      return numberOverflow(error);
    }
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
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: false,
    dollarQuotes: false,
    identifierCase: "insensitive",
    identifiers: ['"', "`", "["],
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: false,
    executableComments: false,
    placeholders: { question: true, dollarNumber: false, named: [":", "@", "$"] },
  },
  defaultTemporalStorage: "iso-text",
  nativeColumns: {
    reference: "qualified",
    compatible: (type) => type === "integer",
    checkedTransfer: { integer: "whole-numbers", string: "text" },
    checkValue(value, type, source, index, databaseType) {
      // A numeric affinity still admits text. SUM would quietly take its
      // numeric prefix, or zero. DECIMAL can store integers and reals.
      if (databaseType && type !== "integer" && type !== "float" && type !== "decimal")
        return value;
      const expected = type === "decimal" ? "float" : type;
      const checked = sql`novi_checked(${value}, ${param(expected, "text")}, ${raw(String(source))}, ${raw(String(index))})`;
      // A JS function can truncate text at a NUL or replace invalid bytes.
      // Keep the text in SQLite until the final projection.
      return type === "string"
        ? sql`CASE WHEN TYPEOF(${value})=${param("text", "text")} THEN ${value} ELSE ${checked} END`
        : checked;
    },
    key: asciiName,
    // A duplicate of x or x:2 can take x:1. After several duplicates
    // the suffix is random, so reserve that whole family.
    shadowed(keys) {
      const seen = new Set<string>();
      const families = new Set<string>();
      const base = (key: string) => key.replace(/:[0-9]*$/, "");
      for (const key of keys) {
        if (seen.has(key)) families.add(base(key));
        seen.add(key);
      }
      return new Set(keys.filter((key) => key !== base(key) && families.has(base(key))));
    },
    describe: describeSelect,
  },
  // SQLite has no type for times: a column declared DATETIME or TIMESTAMP holds ISO text, read
  // as a wall-clock time where it names no offset.
  nativeTimes: [{ pattern: /^(?:DATETIME|TIMESTAMP)\b/i, time: "source-local" }],
};
