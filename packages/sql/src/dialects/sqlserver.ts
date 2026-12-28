import { type BaseType, formatLocal, formulasTooDeep, NoviError, type TimeUnit } from "@novi/core";
import {
  binWriter,
  normalExp,
  powerWriter,
  roundDigits,
  STANDARD_FUNCTIONS,
  substringBounds,
  without,
} from "../compile/functions.ts";
import { AS_INSTANT } from "../compile/share.ts";
import type {
  CallContext,
  ClockPart,
  Compiled,
  Dialect,
  FunctionWriter,
  StoredRead,
  StoredText,
  TextMatch,
} from "../dialect.ts";
import {
  join,
  numberOutOfRange,
  once,
  param,
  raw,
  render,
  type Sql,
  sql,
  tableParam,
  word,
} from "../sql.ts";
import { type CharTable, foldTable, lowerTable, upperTable } from "./case.ts";
import {
  engineError,
  errorField,
  noList,
  numberOverflow,
  offsetClause,
  plainOutput,
  quotientOf,
  scaleOf,
  singleKeyOrder,
} from "./common.ts";
import { exactDivide, groupArithmetic } from "./doubles.ts";
import type { Digits } from "./exact.ts";
import { exactDecimals, typeDigits } from "./sqlserver-exact.ts";
import {
  DATETIME2_RANGE,
  LAST_DAY,
  type Steps,
  secondsAt,
  shiftSteps,
  zoneSteps,
} from "./sqlserver-zones.ts";

/**
 * SQL Server 2017 and later, and Azure SQL Database and Managed Instance:
 * T-SQL that every supported version runs with one meaning, written from
 * Microsoft's reference. What a later version added (`DATETRUNC`,
 * `GREATEST`, `IS NOT DISTINCT FROM`, regular expressions) is not used, so
 * a question means the same on each.
 *
 * | Kind | SQL Server value |
 * | --- | --- |
 * | `instant` | A `datetime2` holding the instant's UTC reading; a stored `datetimeoffset` is read as one. |
 * | `source-local`, `report-local` | A `datetime2` whose reading is the wall-clock time. |
 * | `date` | A `date`. |
 *
 * T-SQL differs from the other engines' SQL in its shape, which the
 * compiler asks the dialect of: a predicate is not a value (`truth`), a row
 * limit is written at the head of a select (`window`), a statement groups
 * by neither a position nor a constant (`groupBy`), and it sorts by an
 * output's name only alone (`orderByInputs`).
 *
 * It refuses a `CASE` more than ten levels deep, so what this dialect
 * writes nests as few as it can.
 */

/**
 * The settings every run's session has, which the driver sets. The first
 * seven are those SQL Server's own clients set and its indexed views and
 * computed columns need: missing values compare as missing, text joined
 * with a missing value is missing, `"…"` is a name, and a number past its
 * type or a division by zero fails rather than becomes missing.
 * `NUMERIC_ROUNDABORT` off lets a type cut places, which the dialect
 * refuses before it runs where it would matter (`sqlserver-exact.ts`).
 * `LANGUAGE` fixes the words of its errors, and with `DATEFORMAT` how a
 * date written as text reads; nothing the dialect writes depends on
 * `DATEFIRST`.
 */
const SETTINGS = {
  LANGUAGE: "us_english",
  DATEFORMAT: "ymd",
  ANSI_NULLS: "ON",
  ANSI_PADDING: "ON",
  ANSI_WARNINGS: "ON",
  ARITHABORT: "ON",
  CONCAT_NULL_YIELDS_NULL: "ON",
  QUOTED_IDENTIFIER: "ON",
  NUMERIC_ROUNDABORT: "OFF",
} as const;

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

/**
 * The collation text is compared by: its UTF-16 code units, whatever a
 * column's or the database's own is.
 *
 * SQL Server takes no `COLLATE` on what one was already written for, so it
 * is written once, where text comes from: a stored column (`textRead`), a
 * bound value (`textConstant`), and what is not text written as text
 * (`asText`). Each function of text then gives its own in the collation of
 * the text it is given, and writes none.
 */
const EXACT = "Latin1_General_100_BIN2";
/** A collation that counts a character outside the first plane as one, for lengths and positions. */
const COUNTING = "Latin1_General_100_CS_AS_SC";

/** `text`, which no `COLLATE` was written for, in `collation`. */
const collate = (text: Sql, collation: string = EXACT): Sql =>
  sql`(${text} COLLATE ${raw(collation)})`;

/** Text a `COLLATE` was written for as text in none, by way of its bytes, which have none. */
const withoutCollation = (text: Sql): Sql =>
  sql`CAST(CAST(${text} AS varbinary(max)) AS nvarchar(max))`;

/** A text constant of Novi's own. Without its `N`, SQL Server would read it in the database's code page. */
const unicode = (text: string): Sql => raw(`N'${text.replaceAll("'", "''")}'`);

/** Text as `nvarchar(max)`, so what is joined to it or replaced in it is not cut at 4,000 characters. */
const long = (text: Sql): Sql => sql`CAST(${text} AS nvarchar(max))`;

/** Text joined as it is, missing when any part is. */
const joined = (parts: readonly Sql[]): Sql => {
  const [first, ...rest] = parts;
  if (first === undefined) return unicode("");
  return sql`(${join([long(first), ...rest], " + ")})`;
};

/** Text joined without the parts that are missing: `CONCAT` leaves them out, and takes 254 values. */
const present = (parts: readonly Sql[]): Sql => {
  const [first = unicode(""), ...rest] = parts.slice(0, 200);
  const others = parts.slice(200);
  return sql`CONCAT(${join([long(first), ...rest], ", ")}, ${others.length > 0 ? present(others) : unicode("")})`;
};

/** A character past the first plane, which SQL Server keeps as two halves. */
const HALVED = /[\u{10000}-\u{10ffff}]/u;
const wholes = new WeakMap<CharTable, CharTable>();

/**
 * A table without the letters past the first plane (Deseret's, Adlam's):
 * `TRANSLATE` under a binary collation replaces halves of characters, and
 * half of such a letter is half of others too (U+1F400, a rat, would become
 * U+1F428, a koala). Those letters keep their case.
 */
function firstPlane(table: CharTable): CharTable {
  let own = wholes.get(table);
  if (own === undefined) {
    const to = [...table.to];
    const kept = [...table.from].flatMap((char, index): [string, string][] =>
      HALVED.test(char) ? [] : [[char, to[index] as string]],
    );
    own = { from: kept.map(([char]) => char).join(""), to: kept.map(([, char]) => char).join("") };
    wholes.set(table, own);
  }
  return own;
}

/** Characters replaced one for one by a table of Novi's, whatever the engine's own case tables say. */
function translate(text: Sql, table: CharTable): Sql {
  const { from, to } = firstPlane(table);
  return sql`TRANSLATE(${text}, ${tableParam(from, "text")}, ${tableParam(to, "text")})`;
}

let folded: ReadonlyMap<string, string> | undefined;
/** Text folded here by the table `translate` folds by there. */
function foldHere(text: string): string {
  if (folded === undefined) {
    const table = firstPlane(foldTable());
    const to = [...table.to];
    folded = new Map([...table.from].map((char, index) => [char, to[index] as string]));
  }
  const map = folded;
  return [...text].map((char) => map.get(char) ?? char).join("");
}

/** Characters a `LIKE` pattern would read as its own: `[` opens a set in T-SQL. */
const SPECIAL = ["!", "%", "_", "["] as const;
/** The most characters of a pattern `LIKE` takes: 8,000 bytes. */
const LONGEST_PATTERN = 4_000;

const patternTooLong = (): NoviError =>
  new NoviError(
    "invalid-query",
    "SQL Server looks for at most 3,998 characters inside text, and counts each %, _, [, and ! twice. Look for a shorter part of it.",
  );

/**
 * Whether `text` holds `needle` where asked, by its characters: `LIKE`
 * under a binary collation, with every character of the needle its own.
 * Ignoring case, both sides are folded by Unicode's simple folding first,
 * a constant here and the rest there.
 */
function textMatch(text: Sql, needle: Compiled, where: TextMatch, caseSensitive: boolean): Sql {
  const constant = needle.literal?.value;
  const around = (inner: Sql): Sql[] =>
    where === "contains"
      ? [unicode("%"), inner, unicode("%")]
      : where === "starts"
        ? [inner, unicode("%")]
        : [unicode("%"), inner];
  let pattern: Sql;
  if (typeof constant === "string") {
    const own = caseSensitive ? constant : foldHere(constant);
    const escaped = own.replace(/[!%_[]/g, (char) => `!${char}`);
    const whole = `${where === "starts" ? "" : "%"}${escaped}${where === "ends" ? "" : "%"}`;
    if (whole.length > LONGEST_PATTERN) throw patternTooLong();
    pattern = collate(param(whole, "text"));
  } else {
    let escaped = long(caseSensitive ? needle.sql : translate(needle.sql, foldTable()));
    for (const char of SPECIAL) {
      escaped = sql`REPLACE(${escaped}, ${unicode(char)}, ${unicode(`!${char}`)})`;
    }
    pattern = joined(around(escaped));
  }
  const side = caseSensitive ? text : translate(text, foldTable());
  return sql`(${side} LIKE ${pattern} ESCAPE '!')`;
}

/** Digits as `LIKE` reads them: `D(2)` is two. */
const D = (count: number): string => "[0-9]".repeat(count);

/** A character type as the driver names it: whether it holds Unicode, is padded, how long, and its collation. */
const TEXT_TYPE = /^(n?)(var)?char(?:\((max|\d+)\))?(?:\s+collate\s+(\w+))?$/i;

/** The types of text that take part in no comparison, and what each is read as. */
const READ_AS: Readonly<Record<string, (column: Sql) => Sql>> = {
  text: (column) => sql`CAST(CAST(${column} AS varchar(max)) AS nvarchar(max))`,
  ntext: (column) => sql`CAST(${column} AS nvarchar(max))`,
  xml: (column) => sql`CAST(${column} AS nvarchar(max))`,
};

/** Whether a type holds text, as the driver names it. */
const holdsText = (type: string): boolean =>
  TEXT_TYPE.test(type) || Object.hasOwn(READ_AS, nameOfType(type));

/** A type's name alone: `nvarchar`, of `nvarchar(50) collate Latin1_General_CI_AS`. */
const nameOfType = (type: string): string => type.toLowerCase().replace(/[\s(].*$/s, "");

/**
 * A column of characters read by its characters (`EXACT`), as Unicode, and
 * without the blanks a `char` is padded with, which the driver leaves out
 * too. A filter for one value compares the stored column first, with the
 * value as the column's own type and collation, so an index on the column
 * serves it: a character the column's code page lacks, or one past its
 * length, is cut there, and the comparison of the text beside it decides.
 * The value is given the column's collation before it is cut to its type:
 * the code page it is cut to is that collation's.
 */
function textRead(column: Sql, databaseType: string): StoredRead {
  const type = databaseType.trim();
  const readAs = READ_AS[nameOfType(type)];
  if (readAs !== undefined) return { sql: collate(readAs(column)), column };
  const found = TEXT_TYPE.exec(type);
  // Text of a type the server named otherwise (an alias) is compared by its characters all the same.
  if (found === null) return { sql: collate(column), column };
  const [, national = "", varying = "", length, collation] = found;
  const size = length?.toLowerCase();
  const wide =
    size === undefined || size === "max" || Number(size) > 4_000
      ? "nvarchar(max)"
      : `nvarchar(${size})`;
  let text = national === "" ? sql`CAST(${column} AS ${raw(wide)})` : column;
  if (varying === "") text = sql`RTRIM(${text})`;
  const read = collate(text);
  if (collation === undefined || size === undefined) return { sql: read, column };
  const own = raw(`${national}${varying}char(${size})`);
  return {
    sql: read,
    column,
    key: /_BIN2$/i.test(collation) ? type.toLowerCase() : undefined,
    compare: (operator, constant) => {
      const value = constant.literal?.value;
      if (operator !== "=" || typeof value !== "string") {
        return sql`(${read} ${raw(operator)} ${constant.sql})`;
      }
      const stored = sql`CAST(${collate(param(value, "text"), collation)} AS ${own})`;
      return sql`(${column} = ${stored} AND ${read} = ${constant.sql})`;
    },
  };
}

const UUID = /^uniqueidentifier$/i;

/** A `uniqueidentifier` as text, in the small letters every other engine writes one in. */
function storedText(column: Sql, databaseType: string): StoredText | undefined {
  if (!UUID.test(databaseType)) return undefined;
  const text = collate(sql`LOWER(CAST(${column} AS nvarchar(36)))`);
  return {
    sql: text,
    column,
    key: "uuid",
    // The cast fails for a text of over 8,000 bytes; the comparison beside it decides.
    equals: (value) =>
      sql`(${column} = TRY_CAST(LEFT(${value}, 36) AS uniqueidentifier) AND ${text} = ${value})`,
  };
}

/** Text equal character for character: SQL Server compares without trailing blanks, so its length decides them. */
const sameText = (a: Sql, b: Sql): Sql =>
  sql`(${a} = ${b} AND DATALENGTH(${a}) = DATALENGTH(${b}))`;

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

const float = (value: Sql): Sql => sql`CAST(${value} AS float)`;
/** A number as a double. A constant is bound as the decimal it is written as, so it is always cast. */
const asDouble = (value: Compiled): Sql =>
  value.type === "float" && value.literal === undefined ? value.sql : float(value.sql);

/** A whole number as the widest type arithmetic fails in rather than wraps. */
const wide = (value: Compiled): Sql =>
  value.type === "integer" ? sql`CAST(${value.sql} AS bigint)` : value.sql;

/**
 * A whole number in arithmetic with a decimal, as a decimal of its own
 * digits: SQL Server would give a bound one the digits of its type, which
 * are more than the rules count (`sqlserver-exact.ts`).
 */
const asDecimal = (value: Compiled): Sql => {
  const literal = value.literal?.value;
  // Exact digits past a JavaScript number are bound as a decimal of their own.
  if (value.type !== "integer" || value.digits !== undefined || typeof literal === "string") {
    return value.sql;
  }
  const digits =
    typeof literal === "number"
      ? String(Math.abs(literal)).length
      : (typeDigits(value.databaseType ?? "bigint")?.precision ?? 19);
  return sql`CAST(${value.sql} AS decimal(${raw(String(digits))}, 0))`;
};

/** A value as a decimal of `digits`, which hold every value it can have. */
const asDigits = (value: Sql, { precision, scale }: Digits): Sql =>
  sql`CAST(${value} AS decimal(${raw(String(precision))}, ${raw(String(scale))}))`;

/**
 * A choice between numbers (`case`, `coalesce`) with each value in the type
 * of the choice: a double, or a decimal of the digits the rules count for
 * it. SQL Server takes the most whole digits and the most places of the
 * types it is given, and cuts places to fit: 2.5 beside a `decimal(38, 0)`
 * is 3. A whole number bound as an `int` has ten digits there, and what
 * `FLOOR` gives a type the reference does not say.
 */
const inOneType =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const { type } = context.call;
    if (type !== "float" && type !== "decimal") return writer(context);
    const written = (value: Compiled): Sql => {
      if (type === "float") return asDouble(value);
      return value.digits === undefined ? asDecimal(value) : asDigits(value.sql, value.digits);
    };
    const args = context.args.map((arg) =>
      arg.type === "integer" || arg.type === "decimal" || arg.type === "float"
        ? { ...arg, sql: written(arg) }
        : arg,
    );
    return writer({ ...context, args });
  };

/** An operand of `+`, `-`, `*`, or `abs` as its result's type is computed in. */
const operand = (value: Compiled, context: CallContext): Sql => {
  switch (context.call.type) {
    case "float":
      return asDouble(value);
    case "decimal":
      return asDecimal(value);
    default:
      return wide(value);
  }
};

const infix =
  (operator: string): FunctionWriter =>
  (context) => ({
    sql: sql`(${join(
      context.args.map((arg) => operand(arg, context)),
      ` ${operator} `,
    )})`,
    type: context.call.type,
  });

const arithmetic = groupArithmetic(
  {
    "+": infix("+"),
    "*": infix("*"),
    "-": (context) =>
      context.args.length > 1
        ? infix("-")(context)
        : { sql: sql`(- ${operand(first(context), context)})`, type: context.call.type },
    abs: (context) => ({
      sql: sql`ABS(${operand(first(context), context)})`,
      type: context.call.type,
    }),
  },
  false,
);

function first(context: { args: Compiled[] }): Compiled {
  return context.args[0] as Compiled;
}

/** `writer` over its arguments as doubles. */
const inDoubles =
  (writer: FunctionWriter): FunctionWriter =>
  (context) =>
    writer({
      ...context,
      args: context.args.map((arg) => ({ sql: asDouble(arg), type: "float" as const })),
    });

/**
 * A double as a decimal of its 15 significant digits, `places` of the
 * decimal's 38 after the point: with 18, a double from 0.0001 up to 10^15;
 * with 30, one nearer zero, down to 10^-15. SQL Server reads a `float` as a
 * decimal of 17 digits, which is not the shortest text that names it (0.1
 * is 0.10000000000000001), so it is rounded to as many places as leave 15,
 * by its magnitude.
 */
const fifteenDigits = (value: Sql, places: 18 | 30 = 18): Sql =>
  sql`ROUND(CAST(${value} AS decimal(38, ${raw(String(places))})), 14 - CAST(FLOOR(LOG10(ABS(${value}))) AS int))`;

/** Whether a double is written without an exponent, and rounded as it is written. */
const ordinary = (value: Sql): Sql => sql`ABS(${value}) >= 0.0001 AND ABS(${value}) < 1e15`;

/** The zeros after the last digit of a decimal's text left out, and then a point with nothing after it. */
function trimmedZeros(text: Sql): Sql {
  const strip = (inner: Sql, char: string) =>
    sql`REPLACE(RTRIM(REPLACE(${inner}, '${raw(char)}', ' ')), ' ', '${raw(char)}')`;
  return strip(strip(text, "0"), ".");
}

const round: FunctionWriter = (context) => {
  const value = first(context);
  const places = roundDigits(context);
  const digits = raw(String(places));
  const type = context.call.type;
  let rounded: Sql;
  if (value.type === "float") {
    const x = asDouble(value);
    const cut = (decimal: Sql) => sql`CAST(ROUND(${decimal}, ${digits}) AS float)`;
    // The reference says nothing of how ROUND rounds a float, so none is given to it. No place
    // is asked for past the tenth; 1e15 has no digit after the point that 15 significant ones
    // would keep; and 1e27 none that ten places before it would change by their digits.
    rounded = sql`(CASE WHEN ABS(${x}) < 1e-11 THEN 0e0 WHEN ABS(${x}) < 0.0001 THEN ${cut(fifteenDigits(x, 30))} WHEN ABS(${x}) < 1e15 THEN ${cut(fifteenDigits(x))}${
      places >= 0
        ? raw("")
        : sql` WHEN ABS(${x}) < 1e27 THEN ${cut(sql`CAST(${x} AS decimal(38, 0))`)}`
    } ELSE ${x} END)`;
  } else if (value.type === "integer") {
    rounded =
      places >= 0 ? wide(value) : sql`ROUND(CAST(${value.sql} AS decimal(20, 0)), ${digits})`;
  } else {
    // ROUND gives the type it is given, which one more whole digit may not fit: 9.5 is 10.
    const known = value.digits ?? typeDigits(value.databaseType ?? "");
    const type =
      known === null || known.precision >= 38
        ? undefined
        : raw(`decimal(${known.precision + 1}, ${known.scale})`);
    const widened = type === undefined ? value.sql : sql`CAST(${value.sql} AS ${type})`;
    rounded = sql`ROUND(${widened}, ${digits})`;
  }
  if (type === "integer") rounded = sql`CAST(${rounded} AS bigint)`;
  else if (type === "float" && value.type !== "float") rounded = float(rounded);
  return { sql: rounded, type };
};

/** A value as text in the collation `EXACT`, as the other engines write it. */
function asText(value: Compiled): Sql {
  switch (value.type) {
    case "string":
      return value.sql;
    case "boolean":
      return collate(
        sql`CASE WHEN ${value.sql} = 1 THEN N'true' WHEN ${value.sql} = 0 THEN N'false' END`,
      );
    case "float": {
      const x = asDouble(value);
      const shown = trimmedZeros(collate(sql`CAST(${fifteenDigits(x)} AS varchar(60))`));
      return sql`(CASE WHEN ${x} = 0 THEN N'0' WHEN ${ordinary(x)} THEN CAST(${shown} AS nvarchar(60)) ELSE CONVERT(nvarchar(60), ${x}, 2) END)`;
    }
    case "date":
      return collate(sql`CONVERT(nvarchar(10), ${value.sql}, 23)`);
    case "datetime":
      return collate(sql`CONVERT(nvarchar(30), ${value.sql}, 121)`);
    default:
      return collate(sql`CAST(${value.sql} AS nvarchar(60))`);
  }
}

/** The most bytes of a text that a cast to a number takes. */
const MOST_CAST = 8_000;
/** The characters `to-number` allows around a number. */
const SPACE = raw("CONCAT(N' ', NCHAR(9), NCHAR(10), NCHAR(13))");

/**
 * Text read as a double by the grammar of `to-number` (`NUMBER_GRAMMAR`).
 * SQL Server has regular expressions from 2025 only, and reads more than
 * the grammar as a number (empty text is 0), so each of its rules is a
 * `LIKE`: the characters a number has, a sign first or after the exponent's
 * letter, one point and one exponent, a digit first or after the point,
 * and an exponent of one to three digits. A number past the largest double
 * is missing, as `TRY_CAST` gives it; where it gives none for one too near
 * zero to hold, that is zero. It fails for a longer text than it takes,
 * which is missing too.
 */
function toNumber(text: Sql): Sql {
  const number = once(sql`TRIM(${SPACE} FROM ${text})`);
  const like = (...patterns: string[]) =>
    sql`(${join(
      patterns.map((pattern) => sql`${number} LIKE ${unicode(pattern)}`),
      " OR ",
    )})`;
  const starts = like("[0-9]%", "[-+][0-9]%", ".[0-9]%", "[-+].[0-9]%");
  const wrong = like("%[^-+.0-9eE]%", "%[^eE][-+]%", "%.%.%", "%[eE]%.%", "%[eE]%[eE]%");
  const power = [1, 2, 3].flatMap((count) => [`%[eE]${D(count)}`, `%[eE][-+]${D(count)}`]);
  const read = sql`CASE WHEN TRY_CAST(${number} AS float) IS NOT NULL THEN TRY_CAST(${number} AS float) WHEN ${number} LIKE ${unicode(`%[eE]-${D(3)}`)} THEN CAST(0 AS float) END`;
  return sql`(CASE WHEN DATALENGTH(${number}) <= ${raw(String(MOST_CAST))} AND ${starts} AND NOT ${wrong} AND (${number} NOT LIKE N'%[eE]%' OR ${like(...power)}) THEN ${read} END)`;
}

/** What a choice between values that are all missing is: T-SQL gives a `NULL` alone no type a `CASE` can have. */
const NO_VALUE: Partial<Record<BaseType, string>> = {
  string: "nvarchar(1)",
  float: "float",
  boolean: "bit",
  date: "date",
  datetime: "datetime2(0)",
  time: "time(0)",
};

/**
 * The type of a missing value in a choice, which takes no digit from the
 * others: beside a `decimal(38, 38)`, a whole digit of its own would cost
 * the choice a place.
 */
const missingType = ({ call, args }: CallContext): string => {
  if (call.type !== "decimal") return NO_VALUE[call.type] ?? "int";
  const places = args.some(
    (arg) =>
      arg.type === "decimal" && (arg.digits ?? typeDigits(arg.databaseType ?? ""))?.scale !== 0,
  );
  return places ? "decimal(1, 1)" : "decimal(1, 0)";
};

/** `writer` with each constant that is missing written with the type of the choice it is a value of. */
const typedMissing =
  (writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const missing = sql`CAST(NULL AS ${raw(missingType(context))})`;
    return writer({
      ...context,
      args: context.args.map((arg) =>
        arg.literal !== undefined && arg.literal.value === null ? { ...arg, sql: missing } : arg,
      ),
    });
  };

/** The least or the greatest of true and false, which T-SQL compares but does not aggregate. */
const ofBits =
  (name: "MIN" | "MAX", writer: FunctionWriter): FunctionWriter =>
  (context) => {
    const value = first(context);
    if (value.type !== "boolean") return writer(context);
    return {
      sql: sql`CAST(${raw(name)}(CAST(${value.sql} AS tinyint)) AS bit)`,
      type: "boolean",
    };
  };

const standard = (name: string): FunctionWriter => STANDARD_FUNCTIONS[name] as FunctionWriter;

/** Whole numbers a `bigint` holds the total of, whatever a table's rows: those of 32 bits. */
const NARROW = /^(?:tiny|small)?int$/i;

/** The most places a decimal may have to be binned exactly beside a whole number of 19 digits. */
const BINNED_PLACES = 18;

/** The whole minutes from the first time a `datetime2` holds to the last: no move is of more, in any unit. */
const MINUTES_HELD = (LAST_DAY + 1) * 24 * 60 - 1;

/**
 * A time moved, its amount left out where it is past every time a
 * `datetime2` holds from any other: multiplied to months or minutes, or
 * added to a time's place, it could pass a `bigint`, which fails the
 * statement. So a move fails for no amount, and gives none for such a one.
 */
const timeAdd: FunctionWriter = (context) => {
  const [time, amount] = context.args as [Compiled, Compiled];
  const constant = amount.literal?.value;
  const small =
    typeof constant === "number"
      ? Math.abs(constant) <= 2 ** 31
      : constant === null || NARROW.test(amount.databaseType ?? "");
  if (small) return standard("time-add")(context);
  const count = once(amount.sql);
  const most = raw(String(MINUTES_HELD));
  const held = once(sql`(CASE WHEN ${count} BETWEEN -${most} AND ${most} THEN ${count} END)`);
  return standard("time-add")({ ...context, args: [time, { ...amount, sql: held }] });
};

const own: Record<string, FunctionWriter> = {
  // VAR and STDEV make no promise of a numerically stable computation. A
  // percentile is a window function here, which no aggregate is, and
  // APPROX_COUNT_DISTINCT came in 2019. None is offered.
  ...without(STANDARD_FUNCTIONS, "variance", "stddev"),
  ...arithmetic,
  "/": (context) => {
    const [dividend, divisor] = context.args as [Compiled, Compiled];
    if (!context.perGroup) return { sql: sqlserver.divide(dividend, divisor), type: "float" };
    return { sql: exactDivide(asDouble(dividend), asDouble(divisor), false), type: "float" };
  },
  round,
  floor: (context) => ({
    sql: first(context).type === "integer" ? first(context).sql : sql`FLOOR(${first(context).sql})`,
    type: context.call.type,
  }),
  ceil: (context) => ({
    sql:
      first(context).type === "integer" ? first(context).sql : sql`CEILING(${first(context).sql})`,
    type: context.call.type,
  }),
  power: inDoubles(powerWriter("LOG", false)),
  exp: (context) => ({ sql: normalExp(asDouble(first(context))), type: "float" }),
  sqrt: inDoubles(standard("sqrt")),
  log: inDoubles(standard("log")),
  bin: (context) => {
    const value = first(context);
    if (value.type === "decimal") {
      const digits = value.digits ?? typeDigits(value.databaseType ?? "");
      if (digits === null || digits.scale > BINNED_PLACES) {
        return context.unsupported(
          `SQL Server cannot put decimals of more than ${BINNED_PLACES} places, or of a type it did not report, in bins exactly, so Novi does not offer bins of them.`,
        );
      }
    }
    return binWriter(undefined, (number) =>
      number.type === "float" ? asDouble(number) : wide(number),
    )(context);
  },

  lower: (context) => ({ sql: translate(first(context).sql, lowerTable()), type: "string" }),
  upper: (context) => ({ sql: translate(first(context).sql, upperTable()), type: "string" }),
  trim: (context) => ({ sql: sql`TRIM(${first(context).sql})`, type: "string" }),
  length: (context) => ({
    // LEN leaves out trailing blanks, which are made another character first.
    sql: sql`LEN(${collate(withoutCollation(sql`REPLACE(${first(context).sql}, N' ', N'.')`), COUNTING)})`,
    type: "integer",
  }),
  substring: (context) => {
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const { begin, count } = substringBounds(context, start, length);
    // SUBSTRING needs a length before SQL Server 2025: as many as text can have.
    const part = sql`SUBSTRING(${collate(withoutCollation(text.sql), COUNTING)}, ${begin}, ${count ?? raw("1073741823")})`;
    return { sql: collate(withoutCollation(part)), type: "string" };
  },
  replace: (context) => {
    const [text, from, to] = context.args as [Compiled, Compiled, Compiled];
    return {
      sql: sql`REPLACE(${long(text.sql)}, ${from.sql}, ${to.sql})`,
      type: "string",
    };
  },
  concat: (context) => ({
    sql: present(context.args.map(asText)),
    type: "string",
  }),
  "to-text": (context) => ({ sql: asText(first(context)), type: "string" }),
  "to-number": (context) => {
    const value = first(context);
    return {
      sql: value.type === "string" ? toNumber(value.sql) : asDouble(value),
      type: "float",
    };
  },

  case: inOneType(typedMissing(standard("case"))),
  // As a CASE, which the planner makes of COALESCE out of sight: what it copies is then counted.
  coalesce: inOneType(
    typedMissing((context) => {
      const last = context.args.length - 1;
      return standard("case")({
        ...context,
        args: context.args.flatMap((arg, index): Compiled[] =>
          index === last
            ? [arg]
            : [{ sql: sql`${arg.sql} IS NOT NULL`, type: "boolean", condition: true }, arg],
        ),
      });
    }),
  ),

  count: (context) => {
    const [value] = context.args as [Compiled | undefined];
    return {
      sql: value === undefined ? raw("COUNT_BIG(*)") : sql`COUNT_BIG(${value.sql})`,
      type: "integer",
    };
  },
  "count-distinct": (context) => ({
    sql: sql`COUNT_BIG(DISTINCT ${first(context).sql})`,
    type: "integer",
  }),
  sum: (context) => {
    const value = first(context);
    if (value.type !== "integer") {
      return { sql: sql`SUM(${value.sql})`, type: context.call.type };
    }
    // A total has its operand's type, so a total of 32-bit numbers would fail past 32 bits.
    if (NARROW.test(value.databaseType ?? "")) {
      return { sql: sql`SUM(${wide(value)})`, type: context.call.type };
    }
    return {
      sql: sql`SUM(CAST(${value.sql} AS decimal(38, 0)))`,
      type: context.call.type,
      databaseType: "decimal(38,0)",
    };
  },
  avg: (context) => ({ sql: sql`AVG(${float(first(context).sql)})`, type: "float" }),
  min: ofBits("MIN", standard("min")),
  max: ofBits("MAX", standard("max")),
};

const functions: Record<string, FunctionWriter> = {
  ...own,
  "time-add": timeAdd,
  ...exactDecimals({
    "*": arithmetic["*"],
    "+": arithmetic["+"],
    "-": arithmetic["-"],
    abs: arithmetic.abs,
    sum: own.sum as FunctionWriter,
    min: own.min as FunctionWriter,
    max: own.max as FunctionWriter,
    round,
    floor: own.floor as FunctionWriter,
    ceil: own.ceil as FunctionWriter,
    coalesce: own.coalesce as FunctionWriter,
    case: own.case as FunctionWriter,
  }),
};

/** Calls a time may be made of that fail for no values: conditions, choices, and what is made of a time. */
const NEVER_FAIL: ReadonlySet<string> = new Set([
  ...["and", "or", "not", "is-null", "not-null", "time-range", "now", "time-bucket", "time-add"],
  ...["=", "!=", "<", "<=", ">", ">=", "in", "case", "coalesce"],
]);

/** `Dialect.neverFails`: such a call, but not of decimals, whose digits a common type may not hold. */
function neverFails({ call, args }: CallContext): boolean {
  return (
    call.fn === AS_INSTANT ||
    (NEVER_FAIL.has(call.fn.name) &&
      [call, ...args.filter((arg) => arg.literal === undefined)].every(
        ({ type }) => type !== "decimal",
      ))
  );
}

/** Digits as text (`-12.50`) as the decimal that holds them exactly, or null past 38. */
function decimalOf(text: string): { precision: number; scale: number } | null {
  const match = /^[-+]?([0-9]+)(?:[.]([0-9]+))?$/.exec(text.trim());
  if (match === null) return null;
  const whole = (match[1] as string).replace(/^0+/, "").length;
  const scale = scaleOf(text.trim());
  const precision = Math.max(1, whole) + scale;
  return precision > 38 ? null : { precision, scale };
}

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------

const datetime2 = (value: Sql): Sql => sql`CAST(${value} AS datetime2(7))`;
const DAY_ONE = raw("'00010101'");
const EPOCH = raw("CAST('19700101' AS datetime2(7))");

/** The words `DATEADD` and `DATEDIFF` take for a unit a question names. */
const UNITS: Record<Exclude<TimeUnit, "week">, string> = {
  minute: "minute",
  hour: "hour",
  day: "day",
  month: "month",
  quarter: "quarter",
  year: "year",
};

/** Whole days since 0001-01-01, a Monday. */
const days = (local: Sql): Sql => sql`DATEDIFF(day, ${DAY_ONE}, ${local})`;

/**
 * `local` moved by whole units, missing where it would leave what a
 * `datetime2` holds (years 1 to 9999), which `DATEADD` fails on: a row that
 * says "never" as 9999-12-31 must not fail a question that adds a day.
 */
function moved(time: Sql, amount: Sql, unit: "day" | "month"): Sql {
  const local = once(time);
  const last = unit === "day" ? LAST_DAY : 9_999 * 12 - 1;
  const part = word(UNITS, unit);
  const place = sql`(DATEDIFF(${part}, ${DAY_ONE}, ${local}) + CAST(${amount} AS bigint))`;
  return sql`(CASE WHEN ${place} BETWEEN 0 AND ${raw(String(last))} THEN DATEADD(${part}, ${amount}, ${local}) END)`;
}

/** `instant` moved by whole minutes likewise; by days first, since `DATEADD` takes 32 bits before SQL Server 2025. */
const movedMinutes = (time: Sql, minutes: Sql): Sql => {
  const instant = once(time);
  return sql`(CASE WHEN DATEDIFF_BIG(minute, ${DAY_ONE}, ${instant}) + CAST(${minutes} AS bigint) BETWEEN 0 AND ${raw(String(MINUTES_HELD))} THEN DATEADD(minute, ${minutes} % 1440, DATEADD(day, ${minutes} / 1440, ${instant})) END)`;
};

/**
 * Seconds or milliseconds since 1970, of `perUnit` microseconds each, as an
 * instant of whole microseconds, missing past what a `datetime2` holds. The
 * microsecond is the nearest one, but never of the next second (or
 * millisecond): 59.9999999 is of the minute that a filter, which compares
 * the column as it is stored, finds it in.
 */
function fromMicroseconds(value: Sql, perUnit: 1_000 | 1_000_000): Sql {
  // A column of any number, read as a decimal: a double too large for one is checked first,
  // against whole numbers, which a double holds as they are.
  const scale = perUnit === 1_000 ? 1 : 1000;
  const held = countHeld(value, scale);
  const per = raw(String(perUnit));
  const nearest = once(
    sql`(CASE WHEN ${held} THEN CAST(ROUND(CAST(${value} AS decimal(24, 6)) * ${per}, 0) AS bigint) END)`,
  );
  const last = once(
    sql`(CASE WHEN ${held} THEN (CAST(FLOOR(${value}) AS bigint) + 1) * ${per} - 1 END)`,
  );
  const micro = once(sql`(CASE WHEN ${nearest} > ${last} THEN ${last} ELSE ${nearest} END)`);
  return sql`DATEADD(microsecond, ${micro} % 1000000, DATEADD(second, (${micro} / 1000000) % 86400, DATEADD(day, ${micro} / 86400000000, ${EPOCH})))`;
}

/**
 * A column of whole seconds or milliseconds since 1970 likewise, in two
 * parts that `DATEADD` takes: the days, and what is left of the last.
 */
function fromWhole(column: Sql, unit: "second" | "millisecond"): Sql {
  const scale = unit === "second" ? 1000 : 1;
  const [low, high] = DATETIME2_RANGE.map((at) => raw(String(Math.floor(at / scale))));
  const day = raw(String(86_400_000 / scale));
  const count = once(
    sql`(CASE WHEN ${column} >= ${low as Sql} AND ${column} <= ${high as Sql} THEN CAST(${column} AS bigint) END)`,
  );
  return sql`DATEADD(${raw(unit)}, ${count} % ${day}, DATEADD(day, ${count} / ${day}, ${EPOCH}))`;
}
/** Whether a count of seconds or milliseconds since 1970 is a time either of the two gives: a range of the bare column. */
function countHeld(value: Sql, scale: 1 | 1000): Sql {
  const [first, last] = DATETIME2_RANGE;
  return sql`(${value} >= ${raw(String(first / scale))} AND ${value} < ${raw(String((last + 1) / scale))})`;
}

/** The types of whole numbers. */
const WHOLE_TYPE = /^(?:tiny|small|big)?int$/i;
/**
 * A column that counts seconds or milliseconds since 1970, to compare with
 * a bound: a `real` as a double, since a bound beside it is rounded to a
 * `real` too, by hours near the year 9999.
 */
const counted = (column: Sql, databaseType: string | null | undefined): Sql =>
  /^real$/i.test(databaseType ?? "") ? float(column) : column;

const DAY_TEXT = `${D(4)}-${D(2)}-${D(2)}`;
const MINUTE_TEXT = `${DAY_TEXT}[T ]${D(2)}:${D(2)}`;
const SECOND_TEXT = `${MINUTE_TEXT}:${D(2)}`;

/**
 * Text of the grammar of `iso-text` (`ISO_LOCAL`, `ISO_ZONED`) as a time,
 * without regular expressions: its shape is a `LIKE` for each way it may
 * end, and whether its day and time exist is SQL Server's own reading of
 * ISO 8601 (style 126), which gives missing for one that does not. An
 * offset is read as the minutes it is, up to 14:59, and taken from the
 * reading: a `datetimeoffset` takes none past 14:00. A fraction is cut to
 * milliseconds, never rounded up: 23 characters are read, those the text
 * leaves out taken from a midnight.
 */
function isoText(value: Sql): { day: Sql; local: Sql; reading: Sql; instant: Sql } {
  const column = once(value);
  const lengthOf = (text: Sql): Sql => sql`CAST(DATALENGTH(${text}) AS int) / 2`;
  const like = (text: Sql, pattern: string): Sql => sql`${text} LIKE ${unicode(pattern)}`;
  /** Whether `text` is a time without an offset: to the minute, the second, or a fraction of one. */
  const timed = (text: Sql): Sql => {
    const length = lengthOf(text);
    // SUBSTRING fails for a length below zero, and SQL Server may ask for it before the shape is known.
    const fraction = sql`${like(text, `${SECOND_TEXT}.[0-9]%`)} AND ${length} <= 29 AND SUBSTRING(${text}, 21, ABS(${length} - 20)) NOT LIKE N'%[^0-9]%'`;
    return sql`(${like(text, MINUTE_TEXT)} OR ${like(text, SECOND_TEXT)} OR (${fraction}))`;
  };
  /** `text`, a time without an offset, as a `datetime2`. */
  const readingOf = (text: Sql): Sql =>
    sql`TRY_CONVERT(datetime2(3), LEFT(REPLACE(${text}, N' ', N'T') + SUBSTRING(N'0000-00-00T00:00:00.000', ${lengthOf(text)} + 1, 23), 23), 126)`;

  // An offset is what ends the text from its last sign or `Z` on: as many characters as `tail`.
  const tail = once(sql`PATINDEX(N'%[-+Zz]%', REVERSE(${column}))`);
  const ends = ["[Zz]", `[-+]${D(2)}`, `[-+]${D(2)}[0-5][0-9]`, `[-+]${D(2)}:[0-5][0-9]`];
  const known = join(
    ends.map((end) => like(column, `%${end}`)),
    " OR ",
  );
  // Its hours and minutes as one number with its sign: -530 of `-05:30`, and 0 of `Z`.
  const written = once(
    sql`TRY_CAST(LEFT(REPLACE(TRANSLATE(RIGHT(${column}, ${tail}), N'Zz', N'++'), N':', N'') + N'0000', 5) AS int)`,
  );
  const offset = sql`(${written} - ${written} / 100 * 40)`;
  const body = once(sql`LEFT(${column}, ${lengthOf(column)} - ${tail})`);
  const shown = once(readingOf(body));
  const instant = once(
    sql`(CASE WHEN ${timed(body)} AND (${known}) AND ABS(${written}) < 1500 AND DATEDIFF_BIG(minute, ${DAY_ONE}, ${shown}) - ${offset} BETWEEN 0 AND ${raw(String(MINUTES_HELD))} THEN DATEADD(minute, - ${offset}, ${shown}) END)`,
  );
  const local = sql`(${like(column, DAY_TEXT)} OR ${timed(column)})`;
  const reading = once(readingOf(column));
  return {
    day: sql`(CASE WHEN ${local} THEN CAST(${reading} AS date) WHEN ${instant} IS NOT NULL THEN CAST(LEFT(${column}, 10) AS date) END)`,
    local,
    reading,
    instant,
  };
}

/** The types that hold a day and a time, as the driver names them. */
const OFFSET_TYPE = /^datetimeoffset\b/i;
const TICKS_TYPE = /^datetime$/i;
const MINUTES_TYPE = /^smalldatetime$/i;

/** What a `datetime` and a `smalldatetime` hold, from the first to the last, in epoch milliseconds. */
const TICKS_RANGE = [Date.UTC(1753, 0, 1), Date.UTC(9999, 11, 31, 23, 59, 59, 997)] as const;
const MINUTES_RANGE = [Date.UTC(1900, 0, 1), Date.UTC(2079, 5, 6, 23, 59)] as const;

/**
 * Milliseconds to the first `datetime` that reads as a given last digit or
 * later: it holds three-hundredths of a second, read as .000, .003, and .007.
 */
const TO_TICK = [0, 2, 1, 0, 3, 2, 1, 0, 2, 1] as const;

const positive = (value: number, by: number): number => ((value % by) + by) % by;

/**
 * A constant as a stored column of `databaseType` is compared with it (a
 * reading as if on UTC): past what the type holds, on which side; for a
 * `datetime` or `smalldatetime`, the first value of its own that reads as
 * the constant or later, as its own type, so the column is compared as
 * stored and never converted.
 */
function storedConstant(at: number, databaseType: string | undefined): Sql | "before" | "after" {
  const type = databaseType ?? "";
  const reading = (time: number) => param(formatLocal(time, "UTC"), "local");
  if (TICKS_TYPE.test(type)) {
    const tick = at + (TO_TICK[positive(at, 10)] as number);
    if (at < TICKS_RANGE[0]) return "before";
    if (tick > TICKS_RANGE[1]) return "after";
    return sql`CAST(${reading(tick)} AS datetime)`;
  }
  if (MINUTES_TYPE.test(type)) {
    const minute = at + positive(-at, 60_000);
    if (at < MINUTES_RANGE[0]) return "before";
    if (minute > MINUTES_RANGE[1]) return "after";
    return sql`CAST(${reading(minute)} AS smalldatetime)`;
  }
  if (at < DATETIME2_RANGE[0]) return "before";
  if (at > DATETIME2_RANGE[1]) return "after";
  return reading(at);
}

/** Text of a time within what a `datetime2` holds: one past an end is that end. */
const heldText = (at: number): string =>
  formatLocal(Math.min(Math.max(at, DATETIME2_RANGE[0]), DATETIME2_RANGE[1]), "UTC");

const PARTS: Record<Exclude<ClockPart, "dow">, string> = {
  year: "year",
  quarter: "quarter",
  month: "month",
  day: "day",
  hour: "hour",
  minute: "minute",
  second: "second",
  doy: "dayofyear",
};

/** The first moment a `datetime2` holds, a Monday's. */
const FIRST_MOMENT = raw("CAST('00010101' AS datetime2(0))");

/**
 * A wall-clock time truncated to its unit's start (`DATETRUNC` came in
 * 2022): the whole units since year 1, from its first moment on again. The
 * first week of year 1 starts with the year, whatever day a week starts on.
 */
function truncateLocal(local: Sql, unit: TimeUnit, weekStart: Sql): Sql {
  switch (unit) {
    case "minute": {
      // Minutes since year 1 are more than DATEADD takes: those of the day are few.
      const time = once(local);
      return sql`DATEADD(minute, DATEDIFF(minute, CAST(${time} AS date), ${time}), CAST(CAST(${time} AS date) AS datetime2(0)))`;
    }
    case "week": {
      // Weeks counted from the last one that starts before year 1, whose first day is 0001-01-01 less this many.
      const before = sql`(8 - ${weekStart})`;
      const start = once(sql`((${days(local)} + ${before}) / 7 * 7 - ${before})`);
      return sql`DATEADD(day, CASE WHEN ${start} < 0 THEN 0 ELSE ${start} END, ${FIRST_MOMENT})`;
    }
    default: {
      const part = word(UNITS, unit);
      return sql`DATEADD(${part}, DATEDIFF(${part}, ${DAY_ONE}, ${local}), ${FIRST_MOMENT})`;
    }
  }
}

/** A time moved by the seconds `steps` gives for it, away from UTC or, with `back`, towards it. */
function shifted(steps: Steps, time: Sql, back = false): Sql {
  const at = once(time);
  const seconds = secondsAt(steps, at, back);
  return sql`DATEADD(second, ${back ? sql`- ${seconds}` : seconds}, ${at})`;
}

const toLocal = (instant: Sql, zone: string): Sql =>
  zone === "UTC" ? instant : shifted(zoneSteps(zone).offsets, instant);

const fromLocal = (local: Sql, zone: string): Sql =>
  zone === "UTC" ? local : shifted(zoneSteps(zone).read, local, true);

/** The UTC reading of a `datetimeoffset`, or of a `datetime2`, which is taken to be one. */
const utcReading = (column: Sql): Sql => sql`CAST(SWITCHOFFSET(${column}, 0) AS datetime2(7))`;

/**
 * How a stored column is read (`Dialect.storedRead`):
 *
 * - text by its characters (`textRead`);
 * - `money` and `smallmoney` as the decimal each is, of the digits the rules
 *   count for it (`typeDigits`), since arithmetic on them is done in four
 *   places; a comparison with a constant reads the column as stored;
 * - a `real` as the double that is exactly its value, since arithmetic on
 *   it is done in seven digits;
 * - a `datetimeoffset` as its UTC reading;
 * - a `datetime` as the millisecond its three-hundredths are shown as, and
 *   a `smalldatetime` as a `datetime2`.
 */
function storedRead(
  column: Sql,
  stored: { baseType: BaseType; databaseType: string | undefined },
): StoredRead | undefined {
  const type = stored.databaseType?.trim();
  if (stored.baseType === "string") return textRead(column, type ?? "");
  if (type === undefined) return undefined;
  switch (stored.baseType) {
    case "decimal":
      return /^(?:small)?money$/i.test(type)
        ? {
            sql: asDigits(column, typeDigits(type) as Digits),
            column,
            equalsAsStored: true,
            key: "money",
            compare: (operator, constant) => sql`(${column} ${raw(operator)} ${constant.sql})`,
          }
        : undefined;
    case "float":
      return /^real$/i.test(type) ? { sql: float(column), column } : undefined;
    case "date":
      if (/^date$/i.test(type)) return undefined;
      return holdsText(type)
        ? textRead(column, type)
        : { sql: sql`CAST(${column} AS date)`, column };
    case "datetime":
      if (OFFSET_TYPE.test(type)) {
        return { sql: utcReading(column), column };
      }
      if (TICKS_TYPE.test(type)) return { sql: sql`CAST(${column} AS datetime2(3))`, column };
      if (MINUTES_TYPE.test(type)) return { sql: sql`CAST(${column} AS datetime2(0))`, column };
      return holdsText(type) ? textRead(column, type) : undefined;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** What a person reads for errors of SQL Server's that name what to do about them, by its number. */
const ERRORS: Readonly<
  Record<number, { code: "forbidden" | "query-failed" | "invalid-query"; message: string }>
> = {
  229: {
    code: "forbidden",
    message:
      "The database user Novi signs in with may not read this. Ask the database's administrator to grant it.",
  },
  230: {
    code: "forbidden",
    message:
      "The database user Novi signs in with may not read a column of this. Ask the database's administrator to grant it.",
  },
  // The statement nests CASE, or its parts, deeper than SQL Server reads.
  125: { code: "query-failed", message: formulasTooDeep("SQL Server") },
  191: { code: "query-failed", message: formulasTooDeep("SQL Server") },
  8631: {
    code: "query-failed",
    message:
      "This question is too large for SQL Server to plan. Use fewer values in its lists, or fewer custom columns.",
  },
  8632: {
    code: "query-failed",
    message:
      "This question is too large for SQL Server to plan. Use fewer values in its lists, or fewer custom columns.",
  },
  // A SQL question read by another question is a derived table, whose rules these are.
  1033: {
    code: "invalid-query",
    message:
      "SQL Server takes no ORDER BY in a question that another question reads. Remove it from the SQL question and sort in this one, or add TOP to it.",
  },
  8155: {
    code: "invalid-query",
    message:
      "A column of the SQL question this reads has no name. Name each one in its SQL, as in SELECT COUNT(*) AS orders.",
  },
  8156: {
    code: "invalid-query",
    message:
      "Two columns of the SQL question this reads have the same name. Give each its own name in its SQL.",
  },
  319: {
    code: "invalid-query",
    message:
      "SQL Server takes no WITH in a question that another question reads. Write its parts as subqueries in the SQL question.",
  },
};

/** Numbers past what their type holds: converting a value (220, 8115), a constant (232), and moving a time (517). */
const OVERFLOWS = new Set([220, 232, 248, 517, 8115]);
/** The server, a database, or an account that cannot be reached or signed in to. */
const UNREACHABLE = new Set([4060, 18456, 40197, 40501, 40613, 40615, 49918, 49919, 49920]);

function mapError(error: unknown): NoviError {
  const number = Number(errorField(error, "number") ?? Number.NaN);
  if (Number.isNaN(number)) return engineError("query-failed", error);
  const details = { number: String(number) };
  const known = Object.hasOwn(ERRORS, number) ? ERRORS[number] : undefined;
  if (known !== undefined)
    return new NoviError(known.code, known.message, { cause: error, details });
  if (OVERFLOWS.has(number)) return numberOverflow(error, details);
  if (UNREACHABLE.has(number)) return engineError("datasource-unavailable", error, details);
  // The wait for a lock another transaction holds ran out (1222).
  if (number === 1222) return engineError("query-timeout", error, details);
  return engineError("query-failed", error, details);
}

/** The most characters of a name (`sysname`), those past the first plane counted twice. */
const LONGEST_NAME = 128;

const checkedRows = (rows: number): string => {
  if (!Number.isSafeInteger(rows) || rows < 0)
    throw new Error(`A row limit must be a whole number, not ${rows}.`);
  return String(rows);
};

export const sqlserver: Dialect = {
  id: "sqlserver",
  displayName: "SQL Server",
  // 2,100 for a procedure: four are taken where the driver has a statement's result sent in other
  // types, by the statement and its declarations and by those of the statement that runs it.
  maxParams: 2_096,
  maxStatementBytes: null,
  maxInList: 2_096,
  aggregateConflict: null,
  functions,
  joinStrategies: new Set(["left", "inner", "right", "full"]),
  // Text is equal and sorted without its trailing blanks, and characters
  // past the first plane sort by their surrogates and keep their case.
  departures: new Set(["text-order", "text-equality", "case"]),
  // No fence: SQL Server merges a subquery, and has no word against it. A value a writer
  // computes once is held apart (`heldValue`).
  fence: null,
  mergesSubqueries: true,

  truth: {
    value: (condition) => sql`CAST(CASE WHEN ${condition} THEN 1 ELSE 0 END AS bit)`,
    condition: (value) => sql`(${value} = 1)`,
  },
  definite: (condition, negate) =>
    negate
      ? sql`(CASE WHEN ${condition} THEN 0 ELSE 1 END = 1)`
      : sql`(CASE WHEN ${condition} THEN 1 ELSE 0 END = 1)`,
  textConstant: (placeholder) => collate(placeholder),
  count64: "COUNT_BIG",
  applies: true,
  heldValue: (value) => sql`MAX(${value})`,
  neverFails,
  orderByOutputs: "expression",
  orderByInputs: "always",
  // Missing values sort lowest, so they come last going down.
  orderKey: (value, direction, present) =>
    direction === "desc"
      ? sql`${value} DESC`
      : present === true
        ? sql`${value} ASC`
        : sql`CASE WHEN ${value} IS NULL THEN 1 ELSE 0 END, ${value} ASC`,
  limit: (rows) => raw(`OFFSET 0 ROWS FETCH NEXT ${checkedRows(rows)} ROWS ONLY`),
  offset: offsetClause,
  window(rows, skip, ordered) {
    const none = raw("");
    // FETCH takes no zero.
    if (skip === 0 || rows === 0) return { head: raw(`TOP (${checkedRows(rows)})`), tail: none };
    const order = ordered ? "" : "ORDER BY (SELECT NULL) ";
    return {
      head: none,
      tail: raw(
        `${order}OFFSET ${checkedRows(skip)} ROWS FETCH NEXT ${checkedRows(rows)} ROWS ONLY`,
      ),
    };
  },

  quoteIdentifier(name) {
    if (name.includes("\u0000")) {
      throw new NoviError(
        "invalid-query",
        "A table or column name contains a character that cannot be written.",
      );
    }
    if (name.length > LONGEST_NAME) {
      throw new NoviError(
        "invalid-query",
        `SQL Server takes no name of more than ${LONGEST_NAME} characters. Give “${name.slice(0, 40)}…” a shorter one in the SQL question.`,
      );
    }
    return `[${name.replaceAll("]", "]]")}]`;
  },
  namesParams: true,
  bind(index, value, type) {
    const placeholder = `@p${index}`;
    switch (type) {
      case "text":
      case "zone":
      case "integer":
      case "boolean":
        return { text: placeholder, value };
      case "number": {
        // A decimal of at most 15 digits is the double nearest it when it is
        // compared with one, and compares with a decimal column as stored.
        const decimal = typeof value === "number" ? decimalOf(String(value)) : null;
        if (decimal === null || decimal.precision > 15) return { text: placeholder, value };
        return {
          text: `CAST(${placeholder} AS decimal(${decimal.precision}, ${decimal.scale}))`,
          value: String(value),
        };
      }
      case "exact": {
        const decimal = decimalOf(String(value));
        if (decimal === null) {
          throw numberOutOfRange("SQL Server", String(value), "at most 38 digits");
        }
        return {
          text: `CAST(${placeholder} AS decimal(${decimal.precision}, ${decimal.scale}))`,
          value,
        };
      }
      case "date":
        return { text: `CAST(${placeholder} AS date)`, value };
      case "local":
        return { text: `CAST(${placeholder} AS datetime2(3))`, value };
      case "instant":
        return {
          text: `CAST(${placeholder} AS datetime2(3))`,
          value: value === null ? null : heldText(value as number),
        };
      case "list":
        return noList("SQL Server");
    }
  },

  time: {
    read(column, storage, context) {
      switch (storage) {
        case "instant":
          // A column whose type is not known may name its own offset, which either type has read here.
          return {
            sql: context.databaseType ? column : utcReading(column),
            time: "instant",
          };
        case "local":
          return { sql: column, time: "source-local" };
        case "date":
          return { sql: column, time: "date" };
        case "iso-text": {
          const { day, local, reading, instant } = isoText(column);
          if (context.type === "date") return { sql: day, time: "date" };
          return {
            sql: sql`(CASE WHEN ${local} THEN ${fromLocal(reading, context.sourceZone)} ELSE ${instant} END)`,
            time: "instant",
          };
        }
        case "epoch-seconds":
        case "epoch-ms": {
          const seconds = storage === "epoch-seconds";
          if (WHOLE_TYPE.test(context.databaseType ?? "")) {
            return {
              sql: fromWhole(column, seconds ? "second" : "millisecond"),
              time: "instant",
            };
          }
          const count = counted(column, context.databaseType);
          return { sql: fromMicroseconds(count, seconds ? 1_000_000 : 1_000), time: "instant" };
        }
      }
    },
    ordered: new Set(["instant", "local", "date", "epoch-seconds", "epoch-ms"]),
    // datetime2(3) and below, and the same of datetimeoffset, hold milliseconds at most; the
    // coarser types are compared by their own values (`storedConstant`).
    finerThanMilliseconds: (type) => !/\(\s*[0-3]\s*\)/.test(type),
    storedInstant: storedConstant,
    storedReading: storedConstant,
    exactTime: {
      write: (value) =>
        value.time === "date"
          ? sql`CONVERT(nvarchar(10), ${value.sql}, 23)`
          : sql`CONVERT(nvarchar(27), ${datetime2(value.sql)}, 121)`,
      read: (text, value) =>
        value.time === "date"
          ? sql`CAST(${param(text, "text")} AS date)`
          : datetime2(param(text, "text")),
    },
    // Every time a datetime2 holds is read on every zone's clock (`sqlserver-zones.ts`).
    zoneRange: null,
    toLocal,
    fromLocal,
    shownLocal: (local, zone) => shifted(zoneSteps(zone).skipped, local),
    betweenZones: (local, from, to) => shifted(shiftSteps(from, to), local),
    bucketStart: {
      at: (label, zone) => shifted(zoneSteps(zone).bucketOffsets, label, true),
      shown: (label, zone) => {
        const { bucketSkips } = zoneSteps(zone);
        // Most zones skip no bucket's first reading.
        return bucketSkips.steps.length === 0 ? label : shifted(bucketSkips, label);
      },
    },
    dateToLocal: (date) => sql`CAST(${date} AS datetime2(0))`,
    localToDate: (local) => sql`CAST(${local} AS date)`,
    truncate: truncateLocal,
    part: (local, part) =>
      part === "dow"
        ? sql`((${days(local)} + 1) % 7)`
        : sql`DATEPART(${word(PARTS, part)}, ${local})`,
    addLocal: moved,
    addMinutes: movedMinutes,
    epochSeconds: (value) => sql`(DATEDIFF_BIG(microsecond, ${EPOCH}, ${value}) / 1000000.0)`,
    epochMilliseconds: (value) => sql`DATEDIFF_BIG(millisecond, ${EPOCH}, ${value})`,
    now: () => raw("SYSUTCDATETIME()"),
    // An instant leaves with its offset, so its reader need not be told it is one.
    output: (value, time) =>
      time === "instant" ? sql`CAST(${value} AS datetimeoffset(7))` : value,
  },

  // A float holds no infinity and nothing that is not a number: arithmetic past its range fails.
  finite: (value) => value,
  overflow: "error",
  double: float,
  divide: (a, b) =>
    quotientOf(
      asDouble(a),
      asDouble(b),
      b,
      (value) =>
        // The CASE the planner makes of NULLIF, so what it copies is counted.
        sql`CASE WHEN ${value} <> 0 THEN ${value} END`,
    ),
  quotient: (a, b) => sql`(${float(a)} / ${float(b)})`,
  intDivide: (a, b) => sql`(${a} / ${b})`,
  truncate: (value) => sql`CAST(${value} AS bigint)`,
  toInteger: (value) => sql`CAST(${value} AS bigint)`,

  textMatch,
  storedText,
  storedRead,
  joinText: joined,
  textOrderTotal: false,
  // Text sorts by its UTF-16 code units and without its trailing blanks, which is not the order
  // of its bytes.
  textBytes: null,
  // A character after the last blank keeps blanks inside the text compared.
  groupedText: { order: (text) => sql`(${long(text)} + NCHAR(1))` },
  // "a" and "a " are one group, which would be shown as either, and another at the next reading.
  groupName: (text) => sql`RTRIM(${text})`,
  freeOrder: singleKeyOrder,
  output: (value) => plainOutput(sqlserver, value),
  mapError,

  keyTypes: [
    { baseType: "integer", pattern: "(?:tiny|small|big)?int", group: "whole" },
    {
      baseType: "decimal",
      pattern: "(?:decimal|numeric)\\((\\d+,\\s*\\d+)\\)",
      group: "same",
      identical: true,
    },
    { baseType: "decimal", pattern: "(?:small)?money", group: "money" },
    { baseType: "boolean", pattern: "bit", group: "flag" },
    { baseType: "date", pattern: "date", group: "day" },
    { baseType: "time", pattern: "time\\((\\d)\\)", group: "time", identical: true },
    { baseType: "datetime", pattern: "datetime2\\((\\d)\\)", group: "local", identical: true },
    // Whole minutes, and ticks of 1/300 of a second: a minute is one of them.
    { baseType: "datetime", pattern: "(?:small)?datetime", group: "ticks" },
    {
      baseType: "datetime",
      pattern: "datetimeoffset\\((\\d)\\)",
      group: "instant",
      identical: true,
    },
    { baseType: "string", pattern: "uniqueidentifier", group: "uuid" },
    {
      baseType: "string",
      pattern: "n?(?:var)?char\\((?:\\d+|max)\\)(?: collate \\w+)?",
      group: "text",
      text: true,
    },
  ],
  // Each time a column holds that is not named here is one the result shows.
  keyPresent(value, { baseType, databaseType, temporalStorage }, settings) {
    if (temporalStorage === "iso-text") {
      // The column has a collation of its own, which the reading's comparisons take none of.
      const text = textRead(value, databaseType ?? "").sql;
      const read = sqlserver.time.read(text, temporalStorage, {
        type: baseType === "date" ? "date" : "datetime",
        sourceZone: settings.sourceTimeZone,
      });
      return sql`${read.sql} IS NOT NULL`;
    }
    if (temporalStorage !== "epoch-seconds" && temporalStorage !== "epoch-ms") return undefined;
    return countHeld(counted(value, databaseType), temporalStorage === "epoch-ms" ? 1 : 1000);
  },
  keyText(left, right, a, b) {
    const read = (value: Sql, type: string) => textRead(value, type).sql;
    const exact = sameText(read(left, a), read(right, b));
    // Under one collation the columns are comparable as stored, which every pair of equal texts
    // is; an index on either then serves the join, and the texts decide.
    const collation = (type: string) => /\bcollate (\w+)$/i.exec(type)?.[1]?.toLowerCase();
    const common = collation(a);
    return common !== undefined && common === collation(b)
      ? sql`(${left} = ${right} AND ${exact})`
      : exact;
  },

  syntax: {
    optionalClauses: true,
    tagKinds: ["value", "field-filter"],
    strings: [{ quote: "'", backslash: false }],
    escapeStrings: false,
    dollarQuotes: false,
    identifiers: ["[", '"'],
    identifierCase: "insensitive",
    identifierBracketDoubled: true,
    dashCommentNeedsSpace: false,
    hashComments: false,
    nestedBlockComments: true,
    executableComments: false,
    placeholders: { question: false, dollarNumber: false, named: ["@"], serverValues: true },
  },
  // Its applications mostly keep readings without a zone: datetimeoffset names its own.
  defaultTemporalStorage: "local",
  nativeColumns: {
    reference: "qualified",
    // Names are the same under the database's collation, which mostly ignores case.
    key: (name) => name.toLowerCase(),
    uniqueRequired: true,
    plainSubqueries: true,
    // The server describes a statement's columns without running it.
    describe: (text, dialect) => ({ ...render(text, dialect), describeOnly: true }),
  },
  nativeTimes: [
    { pattern: OFFSET_TYPE, time: "instant" },
    { pattern: /^(?:datetime2|datetime|smalldatetime)\b/i, time: "source-local" },
  ],
  session: { settings: SETTINGS },
};
