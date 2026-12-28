import { formatLocal, ZONED_EVERYWHERE } from "@novi/core";
import {
  binWriter,
  likePattern,
  roundDigits,
  STANDARD_FUNCTIONS,
  widenedArithmetic,
  without,
} from "../compile/functions.ts";
import type {
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredFacts,
  StoredRead,
  TextMatch,
} from "../dialect.ts";
import { join, numberOutOfRange, param, raw, type Sql, sql, word } from "../sql.ts";
import {
  countWithin,
  describeSelect,
  divisionOperands,
  engineError,
  errorField,
  FOLD_FROM,
  FOLD_KEEP,
  FOLD_TO,
  ISO_LOCAL,
  ISO_ZONED,
  limitClause,
  NUMBER_GRAMMAR,
  numberOverflow,
  offsetClause,
  plainOutput,
  quoted,
  quoteWith,
  quotientOf,
  scaleOf,
  singleKeyOrder,
  spaced,
} from "./common.ts";
import { groupArithmetic, rootOfVariance } from "./doubles.ts";
import { exactResults } from "./exact.ts";
import { digitsOf, exactProduct, exactSum, exactTotal } from "./mysql-exact.ts";

/**
 * What MySQL and MariaDB share: the SQL both products run with the same
 * meaning, built into a dialect from what each product does its own way
 * (`MysqlProduct`). Each product is an engine of its own
 * (`dialects/mysql.ts`, `dialects/mariadb.ts`), since a dialect cannot ask
 * which one it writes for.
 *
 * Sessions run in UTC (`SESSION`), so instants are `DATETIME`s holding
 * their UTC reading, and a `TIMESTAMP` column reads as one. Named zones
 * need the server's time zone tables (`CONVERT_TZ` gives missing values
 * without them, which the driver's connection test checks), and the server
 * converts with them only within a range of instants (`MysqlProduct`): a
 * time that needs a zone outside it is missing, never read on another
 * clock. Instants reach the driver as ISO text with `Z`.
 *
 * Text is compared, grouped, and sorted by its code points, whatever a
 * column's collation (`storedRead`): each text column is read as `utf8mb4`
 * under the product's binary collation without padding, and the session's
 * own collation is that one, so constants compare the same way. A filter
 * for one value still compares the stored column first, so its index
 * serves it, then the text exactly. Case is mapped with the case tables of
 * a collation fixed by name (`MysqlProduct.caseCollation`), so it does not
 * depend on a column's collation or on the server's version.
 */

/** What differs between the products this module writes for. */
export interface MysqlProduct {
  /** Stored comparisons established for this product, besides flags and bytes. */
  keyTypes: Dialect["keyTypes"];
  id: string;
  displayName: string;
  /** Whether text matches a regular expression (as `regex` writes it), with case. */
  matches(text: Sql, pattern: string): Sql;
  /** The first match of a regular expression (as `regex` writes it) in text, with case. */
  firstMatch(text: Sql, pattern: string): Sql;
  /** The most digits after the point a `DECIMAL` holds. */
  decimalScale: number;
  /**
   * An instant (a UTC reading) where `CONVERT_TZ` converts it with a named
   * zone, and missing where it would return it unchanged (outside the
   * `TIMESTAMP` range), written with `instant` once, so a time computed from
   * times grows the statement by a step, not a multiple.
   */
  convertible(instant: Sql): Sql;
  /**
   * The last instant `CONVERT_TZ` converts with a named zone, to the
   * second, as the server running the statement has it. Both products'
   * range starts at `FIRST_CONVERTIBLE`.
   */
  lastConvertible: Sql;
  /** A `utf8mb4` collation that orders by code point and keeps trailing spaces. */
  binaryCollation: string;
  /** A `utf8mb4` collation whose `LOWER` and `UPPER` map case by fixed tables. */
  caseCollation: string;
  /**
   * The letters `LOWER` and `UPPER` map to one of more bytes, and what each
   * is mapped to, where the server gives a result only as many bytes as the
   * text had and cuts the rest off: they are replaced first, so what is
   * mapped then never grows. Null where the server makes room.
   */
  growing: Readonly<Record<"lower" | "upper", { from: string; to: string }>> | null;
  /**
   * Any value of `value` in a group, for a server that does not see a
   * grouping's expression again inside a larger one, or with a bound value
   * in it; null where it does.
   */
  anyValue: ((value: Sql) => Sql) | null;
  /** Its error numbers for a statement stopped by its time limit, and by `KILL QUERY`. */
  errors: { timeout: readonly number[]; cancelled: readonly number[] };
}

/** The SQL mode every statement runs in (the driver's statement gate relies on it too). */
export const MYSQL_FAMILY_SQL_MODE =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/**
 * A regular expression of Novi's (`ISO_LOCAL`, `NUMBER_GRAMMAR`) as both
 * products read it. Each reads `$` as the end of the text or the place
 * before a line break that ends it, so "2024-01-15\n" would match a
 * pattern that ends there; the end is written as "no character follows"
 * instead.
 */
/**
 * An aggregate whose result is never infinite here: neither product stores
 * an infinity, and a row's arithmetic fails rather than leave the range, so
 * the smallest and largest of doubles are finite, and are not read as past
 * the range where they are the largest double (`finite`).
 */
const neverInfinite =
  (writer: FunctionWriter | undefined): FunctionWriter =>
  (context) => {
    if (writer === undefined) return context.unsupported("This aggregate is not offered here.");
    return { ...writer(context), nonFinite: false };
  };

export function regex(pattern: string): string {
  return pattern.endsWith("$") ? `${pattern.slice(0, -1)}(?!(?s:.))` : pattern;
}

const zone = (name: string): Sql => param(name, "zone");

/** The first instant either product converts with a named zone (`CONVERT_TZ`). */
const FIRST_CONVERTIBLE = raw("CAST('1970-01-01 00:00:01' AS DATETIME(6))");
const datetime = (value: Sql): Sql => sql`CAST(${value} AS DATETIME(6))`;
/**
 * The milliseconds since 1970 of years 1 to 9999, the last either product
 * holds: MySQL gives the zero date for a count of year 0. A count is kept to
 * them before it is multiplied, which past a `BIGINT` or a `DOUBLE` fails.
 */
const COUNTS = [-62_135_596_800_000, 253_402_300_800_000] as const;
const EPOCH = raw("CAST('1970-01-01 00:00:00' AS DATETIME(6))");
const fromMicroseconds = (count: Sql): Sql =>
  sql`TIMESTAMPADD(MICROSECOND, ROUND(${count}), ${EPOCH})`;

/** Every part but the year, which MySQL gives unsigned: a difference below zero would fail. */
const PARTS: Record<Exclude<ClockPart, "dow" | "year">, string> = {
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

/** The largest double, as text, and the largest double's digits without the point. */
const DOUBLE_MAX = "1.7976931348623157e308";
const DOUBLE_MAX_DIGITS = "17976931348623157";

/** The offset at the end of ISO text, as `firstMatch` finds it. */
const OFFSET = "(Z|z|[+-][0-9]{2}(:?[0-9]{2})?)$";

/** A text type's character set and collation, as the driver writes them into its database type. */
const TEXT_TYPE =
  /^(?:(?:var)?char|(?:tiny|medium|long)?text|enum|set)\b(?:.*\bcharacter set (\w+))?(?:.*\bcollate (\w+))?/i;

/**
 * Only MariaDB's `_nopad_bin` suffix selects direct equality here.
 * Other collations keep the exact comparison, including trailing spaces.
 */
const NO_PAD_BINARY = /_nopad_bin$/i;

/** The types that hold a calendar day, which the server may hold with no day named. */
const DATE_TYPE = /^(?:date|datetime|timestamp)\b/i;

/**
 * Whether a stored `DATE`, `DATETIME`, or `TIMESTAMP` names a day: a year
 * from 1, a month, and a day the month has. Where the SQL mode allows, the
 * server holds the zero date (`0000-00-00`), a zero month or day
 * (`2024-00-10`), and, with `ALLOW_INVALID_DATES`, a day the month does not
 * have (`2024-02-31`); each reads its parts as stored. `LAST_DAY` gives a
 * month's last day by the calendar, or missing for a month it cannot read,
 * so any part missing makes the whole false. The driver checks the same
 * of a value it reads (`namesADay` in the family's driver).
 */
const namesADay = (value: Sql): Sql =>
  sql`(YEAR(${value}) >= 1 AND MONTH(${value}) >= 1 AND DAY(${value}) >= 1 AND DAY(${value}) <= DAY(LAST_DAY(${value})))`;

/**
 * Whether no date that names no day sorts from the day `from` to the day
 * `to` (both included). The server orders such dates among real ones: a
 * zero day before its month's first (`2021-03-00`), a day the month does
 * not have after its last (`2021-02-31`), a zero month before January
 * (`2021-00-10`), and year 0 before every other. So a range within a
 * month that holds none of those needs no check that its dates name a day.
 */
function namesDaysBetween(from: string | undefined, to: string | undefined): boolean {
  if (from === undefined || to === undefined) return false;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/;
  const low = day.exec(from);
  const high = day.exec(to);
  if (low === null || high === null) return false;
  const [y1, m1] = [Number(low[1]), Number(low[2])];
  const [y2, m2] = [Number(high[1]), Number(high[2])];
  if (to < from) return true;
  if (y1 < 1 || y1 !== y2 || m1 !== m2) return false;
  const last = new Date(Date.UTC(y1, m1, 0)).getUTCDate();
  // Within one month: the only dates that name no day sort before its 1st or after its last.
  return Number(low[3]) >= 1 && Number(high[3]) <= last;
}

/**
 * Builds the dialect of one product. Everything here runs with the same
 * meaning on MySQL 8.0.28 and later and on MariaDB 10.6 and later; what
 * does not is asked of `product`.
 */
export function mysqlFamily(product: MysqlProduct): Dialect {
  const matches = (text: Sql, pattern: string): Sql => product.matches(text, regex(pattern));
  const binary = raw(product.binaryCollation);
  const caseCollation = raw(product.caseCollation);

  /** Text as `utf8mb4`, compared by code point, whatever its own character set and collation. */
  const asText = (text: Sql): Sql => sql`(CONVERT(${text} USING utf8mb4) COLLATE ${binary})`;
  /**
   * Text in the case `to`, by the tables of the collation fixed for it, whole
   * (`growing`), with the letters of `first` replaced before it is mapped.
   */
  function cased(to: "lower" | "upper", text: Sql, first = { from: "", to: "" }): Sql {
    let given = sql`(CONVERT(${text} USING utf8mb4) COLLATE ${caseCollation})`;
    for (const letters of [first, product.growing?.[to]]) {
      const others = [...(letters?.to ?? "")];
      [...(letters?.from ?? "")].forEach((char, index) => {
        given = sql`REPLACE(${given}, ${quoted(char)}, ${quoted(others[index] as string)})`;
      });
    }
    return to === "lower" ? sql`LOWER(${given})` : sql`UPPER(${given})`;
  }

  /** An instant's reading in `name`; missing outside the range the server converts. */
  const toLocal = (instant: Sql, name: string): Sql =>
    name === "UTC"
      ? instant
      : sql`CONVERT_TZ(${product.convertible(instant)}, '+00:00', ${zone(name)})`;

  /**
   * `local` read with the offset a day before (`earlier`) and a day after
   * (`later`): each found with a conversion from UTC, the direction both
   * products document, so neither relies on what a conversion from a zone
   * gives at a clock change. Offsets are whole seconds in the time zone
   * tables. A day before or after that is past an end of the range the
   * server converts is probed at that end instead, which no change lies
   * beyond for the server: a reading near an end is still read, and one
   * past it is missing where it is read (`fromLocal`, `shownLocal`).
   */
  function readWithOffsets(
    local: Sql,
    name: string,
  ): { earlier: Sql; later: Sql; before: Sql; after: Sql } {
    const at = zone(name);
    const offset = (probe: Sql) =>
      sql`TIMESTAMPDIFF(SECOND, ${probe}, CONVERT_TZ(${probe}, '+00:00', ${at}))`;
    const before = offset(
      sql`COALESCE(${product.convertible(sql`(${local} - INTERVAL 1 DAY)`)}, ${FIRST_CONVERTIBLE})`,
    );
    const after = offset(
      sql`COALESCE(${product.convertible(sql`(${local} + INTERVAL 1 DAY)`)}, ${product.lastConvertible})`,
    );
    return {
      earlier: sql`(${local} - INTERVAL ${before} SECOND)`,
      later: sql`(${local} - INTERVAL ${after} SECOND)`,
      before,
      after,
    };
  }

  /**
   * A wall-clock time in `name` as an instant, by the rule of
   * `TimeDialect.fromLocal`, for a change of any size: the reading read
   * with the offset a day after is the instant only when it shows the
   * reading again and the offset a day before does not (the reading is
   * after a change that day); otherwise the offset before stands, which
   * is the first instant of a reading shown twice and reads a skipped
   * reading with the offset before the change. Away from a change the two
   * offsets agree and the reading is read with either, so a row asks for
   * three conversions there and the checks only near a change (`CASE`
   * stops at its first true condition). Missing where that instant is
   * outside the range the server converts.
   */
  function fromLocal(local: Sql, name: string): Sql {
    if (name === "UTC") return local;
    const { earlier, later, before, after } = readWithOffsets(local, name);
    const shows = (instant: Sql) => sql`CONVERT_TZ(${instant}, '+00:00', ${zone(name)}) = ${local}`;
    return product.convertible(
      sql`(CASE WHEN ${before} = ${after} THEN ${earlier} WHEN NOT ${shows(earlier)} AND ${shows(later)} THEN ${later} ELSE ${earlier} END)`,
    );
  }

  /**
   * `TimeDialect.shownLocal`, with conversions from UTC alone, as
   * `fromLocal`. A reading `later` shows is one the zone shows (its second
   * instant when it shows it twice). Any other is one it skips, or one in
   * the day before a change, where `later` has the offset after the
   * change; `earlier` has the offset before, so it shows the reading in
   * the second case and the reading past the change in the first.
   */
  function shownLocal(local: Sql, name: string): Sql {
    const { earlier, later } = readWithOffsets(local, name);
    return sql`(CASE WHEN ${toLocal(later, name)} = ${local} THEN ${local} ELSE ${toLocal(earlier, name)} END)`;
  }

  /**
   * Unicode simple case folding (see `FOLD_FROM`): `LOWER` by the fixed
   * case tables, with the letters it does not fold replaced around it,
   * compared by code point.
   */
  function fold(text: Sql): Sql {
    let folded = cased("lower", text, FOLD_KEEP);
    const to = [...FOLD_TO];
    [...FOLD_FROM].forEach((char, index) => {
      folded = sql`REPLACE(${folded}, ${quoted(char)}, ${quoted(to[index] as string)})`;
    });
    return sql`(${folded} COLLATE ${binary})`;
  }

  /** Whether `text` holds `needle` where asked: both by code point, folded first unless with case. */
  function textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
    const side = caseSensitive ? asText : fold;
    return sql`(${side(text)} LIKE ${side(likePattern(needle, where, dialect))} ESCAPE '!')`;
  }

  /** The offset at the end of ISO text as minutes east of UTC; `Z` is 0. */
  function offsetMinutes(offset: Sql): Sql {
    const digits = sql`REPLACE(SUBSTRING(${offset}, 2), ':', '')`;
    const minutes = sql`(CAST(LEFT(${digits}, 2) AS SIGNED) * 60 + (CASE WHEN CHAR_LENGTH(${digits}) = 4 THEN CAST(RIGHT(${digits}, 2) AS SIGNED) ELSE 0 END))`;
    return sql`(CASE WHEN UPPER(${offset}) = 'Z' THEN 0 WHEN LEFT(${offset}, 1) = '-' THEN - ${minutes} ELSE ${minutes} END)`;
  }

  /**
   * ISO text without its offset as a `DATETIME`: a space for `T`, and the
   * fraction cut to milliseconds, the precision Novi carries, so the cast
   * never rounds it up into the next millisecond (or day).
   */
  const isoReading = (text: Sql): Sql => datetime(sql`LEFT(REPLACE(${text}, 'T', ' '), 23)`);

  /**
   * Text read as a double by the grammar of `to-number`. Both products
   * read text past a double's range as the largest double, so a number
   * read as that is checked against its digits: one past the largest
   * double is missing, as on other engines. One below the smallest is
   * read as zero.
   */
  function toNumber(text: Sql): Sql {
    const number = sql`CAST(${text} AS DOUBLE)`;
    // The number without its sign or the space around it.
    const written = product.firstMatch(text, regex("[0-9.]+([eE][-+]?[0-9]+)?"));
    const lowered = sql`LOWER(${written})`;
    const mantissa = sql`SUBSTRING_INDEX(${lowered}, 'e', 1)`;
    const exponent = sql`(CASE WHEN LOCATE('e', ${lowered}) > 0 THEN CAST(SUBSTRING_INDEX(${lowered}, 'e', -1) AS SIGNED) ELSE 0 END)`;
    const digits = sql`REPLACE(${mantissa}, '.', '')`;
    const significant = sql`TRIM(LEADING '0' FROM ${digits})`;
    const whole = sql`(CASE WHEN LOCATE('.', ${mantissa}) > 0 THEN LOCATE('.', ${mantissa}) - 1 ELSE CHAR_LENGTH(${mantissa}) END)`;
    // The number lies in [10^(m-1), 10^m).
    const magnitude = sql`(${whole} - (CHAR_LENGTH(${digits}) - CHAR_LENGTH(${significant})) + ${exponent})`;
    const past = sql`(${magnitude} > 309 OR (${magnitude} = 309 AND TRIM(TRAILING '0' FROM ${significant}) > ${quoted(DOUBLE_MAX_DIGITS)}))`;
    return sql`(CASE WHEN ${matches(text, NUMBER_GRAMMAR)} THEN (CASE WHEN ABS(${number}) = ${raw(DOUBLE_MAX)} AND ${past} THEN NULL ELSE ${number} END) END)`;
  }

  /**
   * A whole number as the dialect computes with it. Arithmetic on an
   * unsigned column fails where its result is below zero, so an unsigned
   * column is computed with as a signed one or, for `BIGINT UNSIGNED`, as
   * a `DECIMAL(20, 0)`, which holds every value of both.
   */
  const wide = (value: Compiled): Sql => {
    const type = value.databaseType?.toLowerCase() ?? "";
    if (!/\bunsigned\b/.test(type)) return value.sql;
    return type.startsWith("bigint")
      ? sql`CAST(${value.sql} AS DECIMAL(20, 0))`
      : sql`CAST(${value.sql} AS SIGNED)`;
  };

  const arithmetic = groupArithmetic(widenedArithmetic(wide));
  const functions: Record<string, FunctionWriter> = {
    ...without(STANDARD_FUNCTIONS),
    ...arithmetic,
    "*": exactProduct(arithmetic["*"], product.decimalScale, product.displayName),
    "+": exactSum(arithmetic["+"], product.decimalScale, product.displayName),
    "-": exactSum(arithmetic["-"], product.decimalScale, product.displayName),
    sum: exactTotal(
      STANDARD_FUNCTIONS.sum as FunctionWriter,
      product.decimalScale,
      product.displayName,
    ),
    min: neverInfinite(STANDARD_FUNCTIONS.min),
    max: neverInfinite(STANDARD_FUNCTIONS.max),
    bin: binWriter(undefined, (value) => (value.type === "integer" ? wide(value) : value.sql)),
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
    lower: (context) => ({
      sql: sql`(${cased("lower", (context.args[0] as Compiled).sql)} COLLATE ${binary})`,
      type: "string",
    }),
    upper: (context) => ({
      // ß has no simple uppercase in Unicode's tables; ẞ, as the shared tables make it.
      sql: sql`(REPLACE(${cased("upper", (context.args[0] as Compiled).sql)}, '\u00DF', '\u1E9E') COLLATE ${binary})`,
      type: "string",
    }),
    // A whole number's average is a decimal with four more places (`div_precision_increment`).
    avg: (context) => ({
      sql: sql`AVG(CAST(${(context.args[0] as Compiled).sql} AS DOUBLE))`,
      type: "float",
    }),
    "to-number": (context) => {
      const value = context.args[0] as Compiled;
      if (value.type !== "string") return { sql: sql`CAST(${value.sql} AS DOUBLE)`, type: "float" };
      return { sql: toNumber(value.sql), type: "float" };
    },
    round: (context) => {
      // Exact values round halves away from zero; doubles round as the C
      // library does (to even), so a double is written as the shortest
      // text that reads back as it and rounded as that decimal. Its 17
      // significant digits end within 30 places for every double from
      // 1e-13, and below that a number rounds to zero; from 1e35 they end
      // before the tens of billions, so rounding leaves it as it is.
      const [value] = context.args as [Compiled];
      const digits = raw(String(roundDigits(context)));
      // A constant past 2^53 is bound as the double it is, whatever its type.
      const constant = value.literal?.value;
      const double =
        value.type === "float" || (typeof constant === "number" && !Number.isSafeInteger(constant));
      if (!double) {
        return { sql: sql`ROUND(${wide(value)}, ${digits})`, type: context.call.type };
      }
      const decimal = sql`CAST(CAST(${value.sql} AS CHAR) AS DECIMAL(65, 30))`;
      return {
        sql: sql`(CASE WHEN ABS(${value.sql}) < 1e35 THEN CAST(ROUND(${decimal}, ${digits}) AS DOUBLE) ELSE ${value.sql} END)`,
        type: context.call.type,
      };
    },
    "to-text": (context) => ({
      sql: sql`CAST(${(context.args[0] as Compiled).sql} AS CHAR)`,
      type: "string",
    }),
  };
  // What gives a decimal carries its digits, so a product or a sum of it is held to the rule.
  const writer = (name: string) => functions[name] as FunctionWriter;
  Object.assign(
    functions,
    exactResults(
      {
        abs: writer("abs"),
        min: writer("min"),
        max: writer("max"),
        round: writer("round"),
        floor: writer("floor"),
        ceil: writer("ceil"),
        coalesce: writer("coalesce"),
        case: writer("case"),
      },
      digitsOf,
    ),
  );

  /**
   * Every text column (`CHAR`, `VARCHAR`, the `TEXT`s, `ENUM`, `SET`) read
   * as `utf8mb4` by code point (`asText`): compared, grouped, sorted, and
   * passed to text functions as other engines do, whatever its collation
   * (which may ignore case, accents, or trailing spaces) and whatever an
   * `ENUM` or `SET` sorts by. A filter for one value compares the stored
   * column first, so its index serves it, then the text exactly; the
   * column's character set and collation (from its database type) make
   * the value comparable with it, so text it cannot hold is unequal,
   * never an error. Columns under one binary collation without padding
   * are equal exactly when their text is, so a join of two compares them
   * as stored.
   */
  function textRead(column: Sql, databaseType: string): StoredRead | undefined {
    const found = TEXT_TYPE.exec(databaseType);
    if (found === null) return undefined;
    const text = asText(column);
    const [, charset, collation] = found;
    if (charset === undefined || collation === undefined) return { sql: text, column };
    // Converted from utf8mb4 by the statement: MySQL takes a bound value for one of the
    // character set around it, and refuses text that set cannot hold.
    const stored = (value: Sql) =>
      charset.toLowerCase() === "utf8mb4"
        ? value
        : sql`(CONVERT(CONVERT(${value} USING utf8mb4) USING ${raw(charset)}) COLLATE ${raw(collation)})`;
    return {
      sql: text,
      column,
      key: NO_PAD_BINARY.test(collation) ? `${charset} ${collation}`.toLowerCase() : undefined,
      compare: (operator, constant) =>
        operator === "="
          ? sql`(${column} = ${stored(constant.sql)} AND ${text} = ${constant.sql})`
          : sql`(${text} ${raw(operator)} ${constant.sql})`,
    };
  }

  /**
   * How a stored column is read (`Dialect.storedRead`): text by code point
   * (`textRead`); a number offered as true or false (`TINYINT(1)`,
   * `BIT(1)`) as "not zero", so -1 and 2 are the true that 1 is wherever
   * the question reads them, and missing stays missing; and a `DATE`,
   * `DATETIME`, or `TIMESTAMP` that names no day as missing
   * (`namesADay`). A filter for false compares the stored number with
   * zero, and one on a time compares the stored column and checks the day
   * beside it, so indexes still serve both.
   */
  function storedRead(column: Sql, stored: StoredFacts): StoredRead | undefined {
    const type = stored.databaseType;
    if (stored.baseType === "string")
      return type === undefined ? undefined : textRead(column, type);
    if (stored.baseType === "boolean") {
      const read = sql`(${column} <> 0)`;
      return {
        sql: read,
        column,
        compare: (operator, constant) => {
          const value = constant.literal?.value;
          if (operator === "=" && typeof value === "boolean") {
            return value ? read : sql`(${column} = 0)`;
          }
          return sql`(${read} ${raw(operator)} ${constant.sql})`;
        },
      };
    }
    if (
      (stored.baseType === "date" || stored.baseType === "datetime") &&
      type !== undefined &&
      DATE_TYPE.test(type)
    ) {
      const present = namesADay(column);
      return {
        sql: sql`(CASE WHEN ${present} THEN ${column} END)`,
        column,
        present,
        presentBetween: namesDaysBetween,
      };
    }
    return undefined;
  }

  const dialect: Dialect = {
    id: product.id,
    displayName: product.displayName,
    maxParams: 65_535,
    mergesSubqueries: false,
    maxStatementBytes: null,
    aggregateConflict: null,
    orderByInputs: "select",
    definite: null,
    // A derived table with a LIMIT is never merged into the query around it:
    // it is materialized, as both products do with any they do not merge.
    // MariaDB 10.6 has no hint for one derived table (NO_MERGE arrives in
    // 12.1, and `derived_merge=off` would materialize every derived table of
    // the statement, row policies' too); MySQL's NO_MERGE is written in the
    // query around it, where a fence is not, and materializes as well.
    fence: "LIMIT 18446744073709551615",
    maxInList: 65_535,
    joinStrategies: new Set(["left", "inner", "right"]),
    // Case by Unicode 9.0 (MySQL) and 5.2 (MariaDB) tables; text by code point.
    departures: new Set(["case"]),
    functions,
    quoteIdentifier: quoteWith("`"),
    bind(_index, value, type) {
      switch (type) {
        case "boolean":
          return {
            text: "CAST(? AS SIGNED)",
            value: value === true ? 1 : value === false ? 0 : value,
          };
        case "integer":
          // The client sends every number as a double, which arithmetic would then be done in.
          return { text: "CAST(? AS SIGNED)", value };
        case "date":
          return { text: "CAST(? AS DATE)", value };
        case "exact": {
          const scale = scaleOf(value);
          if (scale > product.decimalScale) {
            throw numberOutOfRange(
              product.displayName,
              String(value),
              `at most ${product.decimalScale} digits after the point`,
            );
          }
          // Declared with its own digits: the servers multiply by declared digits (`mysql-exact.ts`).
          const whole = (String(value).replace(/^[-+]/, "").split(".")[0] ?? "").replace(/^0+/, "");
          const precision = Math.max(1, whole.length) + scale;
          if (precision > 65) {
            throw numberOutOfRange(product.displayName, String(value), "at most 65 digits");
          }
          return { text: `CAST(? AS DECIMAL(${precision}, ${scale}))`, value };
        }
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
            // An offset is arithmetic, which holds every date; only a named zone needs the server's range.
            const offset = product.firstMatch(column, regex(OFFSET));
            const written = sql`LEFT(${column}, CHAR_LENGTH(${column}) - CHAR_LENGTH(${offset}))`;
            const instant = sql`(${isoReading(written)} - INTERVAL ${offsetMinutes(offset)} MINUTE)`;
            const reading = fromLocal(isoReading(column), context.sourceZone);
            return {
              sql: sql`(CASE WHEN ${zoned} THEN ${instant} WHEN ${local} THEN ${reading} END)`,
              time: "instant",
            };
          }
          case "epoch-seconds":
            return {
              sql: fromMicroseconds(sql`${countWithin(column, 1, COUNTS)} * 1000000`),
              time: "instant",
            };
          case "epoch-ms":
            return {
              sql: fromMicroseconds(sql`${countWithin(column, 1000, COUNTS)} * 1000`),
              time: "instant",
            };
        }
      },
      ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
      // A `TIMESTAMP` or `DATETIME` of four to six digits of a second, and a count since 1970
      // that may hold a fraction, read to the microsecond.
      finerThanMilliseconds: (type) => /\(\s*[4-6]\s*\)|^(?:decimal|double|float)\b/i.test(type),
      storedInstant: null,
      // As the reading of the session's clock, UTC (`driver.ts`), to the microsecond, the finest
      // either engine holds.
      exactTime: {
        write: (value) => sql`DATE_FORMAT(${value.sql}, '%Y-%m-%d %H:%i:%s.%f')`,
        read: (text) => sql`CAST(${param(text, "text")} AS DATETIME(6))`,
      },
      // Every server converts to the end of a 32-bit TIMESTAMP; some further.
      zoneRange: {
        surely: ZONED_EVERYWHERE,
        from: FIRST_CONVERTIBLE,
        to: sql`(${product.lastConvertible} + INTERVAL 1 SECOND)`,
        readings: (name) => ({
          from: toLocal(FIRST_CONVERTIBLE, name),
          to: sql`(${toLocal(product.lastConvertible, name)} + INTERVAL 1 SECOND)`,
        }),
      },
      toLocal,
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
      part: (local, part) => {
        if (part === "dow") return sql`(DAYOFWEEK(${local}) - 1)`;
        if (part === "year") return sql`CAST(YEAR(${local}) AS SIGNED)`;
        return sql`${word(PARTS, part)}(${local})`;
      },
      addLocal: (local, amount, unit) =>
        sql`DATE_ADD(${local}, INTERVAL ${amount} ${raw(unit === "day" ? "DAY" : "MONTH")})`,
      addMinutes: (instant, minutes) => sql`DATE_ADD(${instant}, INTERVAL ${minutes} MINUTE)`,
      // Microseconds as an exact decimal: a division would keep four places (`div_precision_increment`).
      epochMilliseconds: (value) =>
        sql`FLOOR(TIMESTAMPDIFF(MICROSECOND, ${EPOCH}, ${value}) / 1000)`,
      epochSeconds: (value) => sql`(TIMESTAMPDIFF(MICROSECOND, ${EPOCH}, ${value}) * 0.000001)`,
      now: () => raw("UTC_TIMESTAMP(6)"),
      output: (value, time) =>
        time === "instant" ? sql`DATE_FORMAT(${value}, '%Y-%m-%dT%H:%i:%s.%fZ')` : value,
    },
    // Both sort missing values first ascending and last descending, so a
    // descending key needs no other term (an aggregate is then computed
    // once more, not twice).
    orderKey: (value, direction) =>
      direction === "desc" ? sql`${value} DESC` : sql`(${value} IS NULL), ${value} ASC`,
    // `(c0 IS NULL)` reads an input's column c0 before the select's alias, and
    // MariaDB refuses an aggregate's alias there.
    orderByOutputs: "expression",
    groupingKey:
      product.anyValue === null
        ? null
        : (value, name, direction) =>
            direction === "desc"
              ? sql`${name} DESC`
              : sql`(${(product.anyValue as (value: Sql) => Sql)(value)} IS NULL), ${name} ASC`,
    storedRead,
    // Neither product stores an infinity or not a number, but a sum, an
    // average, or a variance of doubles past the range gives one inside a
    // select, and a derived table holds it as the largest double (one that
    // is not a number, as its negative). So exactly the largest is read as
    // past the range: a sum, an average, or a variance of that size is at
    // the range's edge, where missing is allowed (`min` and `max` are never
    // infinite here, and keep it).
    finite: (value) => sql`(CASE WHEN ABS(${value}) < ${raw(DOUBLE_MAX)} THEN ${value} END)`,
    overflow: "error",
    double: (value) => sql`CAST(${value} AS DOUBLE)`,
    expansions: { stddev: rootOfVariance },
    // Exact operands would divide with a limited scale (`div_precision_increment`).
    divide: (a, b) => {
      const [dividend, divisor] = divisionOperands(
        dialect,
        (value) => sql`CAST(${value} AS DOUBLE)`,
        a,
        b,
      );
      return quotientOf(dividend, divisor, b, (value) => sql`NULLIF(${value}, 0)`);
    },
    intDivide: (a, b) => sql`(${a} DIV ${b})`,
    truncate: (value) => sql`TRUNCATE(${value}, 0)`,
    toInteger: (value) => sql`CAST(${value} AS SIGNED)`,
    textMatch,
    joinText: (parts) => sql`CONCAT(${join(parts, ", ")})`,
    output: (value) => plainOutput(dialect, value),
    limit: limitClause,
    offset: offsetClause,
    // Its collations set case, accents, and trailing blanks aside.
    transferChecks: {
      flag: {
        project: (_, stored) => stored,
        accepts: (value) => value === 0 || value === 1 || value === 0n || value === 1n,
      },
    },
    keyTypes: [
      ...product.keyTypes,
      {
        baseType: "boolean",
        keepsKeyOnTransfer: "flag",
        pattern: "tinyint\\(1\\)",
        group: "same",
        identical: true,
        losesKeyOnGrouping: true,
      },
      {
        baseType: "boolean",
        keepsKeyOnTransfer: true,
        pattern: "bit\\(1\\)",
        group: "same",
        identical: true,
      },
      { baseType: "binary", pattern: "varbinary\\(\\d+\\)", group: "bytes" },
    ],
    keyText: (left, right, a, b) => {
      const exact = sql`CAST(CONVERT(${left} USING utf8mb4) AS BINARY) = CAST(CONVERT(${right} USING utf8mb4) AS BINARY)`;
      // Only a known common order can bind the bare equality. In UTF-8
      // conversion to utf8mb4 preserves each character, so byte equality
      // implies equality under even a folding or padding order.
      const order = (type: string) =>
        / character set (?:utf8mb[34]|utf8) collate \w+$/i.exec(type)?.[0].toLowerCase();
      const common = order(a);
      return common && common === order(b) ? sql`(${left} = ${right} AND ${exact})` : exact;
    },
    textOrderTotal: false,
    // A binary string compares by its bytes, trailing blanks too (no collation pads it), once the
    // text is in one character set whatever the column's.
    textBytes: { order: (text) => sql`CAST(CONVERT(${text} USING utf8mb4) AS BINARY)` },
    // InnoDB keeps a table in its primary key's order (its clustered index),
    // and other engines' keys have an index read in order.
    freeOrder: singleKeyOrder,
    mapError(error) {
      const errno = Number(errorField(error, "errno") ?? Number.NaN);
      const details = Number.isNaN(errno) ? undefined : { errno: String(errno) };
      if (product.errors.timeout.includes(errno))
        return engineError("query-timeout", error, details);
      if (product.errors.cancelled.includes(errno)) {
        return engineError("query-cancelled", error, details);
      }
      // ER_DATA_OUT_OF_RANGE: a BIGINT or DOUBLE value past its range.
      if (errno === 1690) return numberOverflow(error, details);
      if ([1040, 1045, 1049, 2002, 2003, 2005, 2006, 2013].includes(errno)) {
        return engineError("datasource-unavailable", error, details);
      }
      return engineError("query-failed", error, details);
    },
    syntax: {
      optionalClauses: true,
      tagKinds: ["value", "field-filter"],
      strings: [
        { quote: "'", backslash: true },
        { quote: '"', backslash: true },
      ],
      escapeStrings: false,
      dollarQuotes: false,
      identifierCase: "exact",
      identifiers: ["`"],
      dashCommentNeedsSpace: true,
      hashComments: true,
      nestedBlockComments: false,
      executableComments: true,
      placeholders: { question: true, dollarNumber: false, named: [] },
    },
    defaultTemporalStorage: "local",
    nativeColumns: {
      reference: "qualified",
      key: (name) => name.toLowerCase(),
      uniqueRequired: true,
      describe: describeSelect,
    },
    // A TIMESTAMP holds instants and reads as its UTC reading; a DATETIME holds wall-clock times.
    nativeTimes: [
      { pattern: /^timestamp\b/i, time: "instant" },
      { pattern: /^datetime\b/i, time: "source-local" },
    ],
    session: {
      settings: {
        time_zone: "+00:00",
        sql_mode: MYSQL_FAMILY_SQL_MODE,
        collation_connection: product.binaryCollation,
      },
    },
  };
  return dialect;
}
