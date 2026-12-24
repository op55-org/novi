import { type BaseType, NoviError, type ParamKind, type TemporalStorage } from "@novi/core/engine";
import { binaryText } from "../../batch-bytes.ts";
import type { DriverValue, SqlParam } from "../../types.ts";

/**
 * SQL Server's types: what each is to Novi, how `tedious` gives its values
 * and what they are handed over as, and how a bound value is declared.
 *
 * `tedious` reads `decimal`, `numeric`, and `money` into doubles, which
 * hold fifteen digits of any decimal exactly and no more. A column that
 * can hold more is asked of the server in another type (`ResultColumn.asked`),
 * as the statement is run (`retypedStatement`): a decimal as its text, and
 * `money` as the bytes of the whole number of ten-thousandths it is.
 */

/** How a column's values, as `tedious` gives them, are handed over. */
export type Reading =
  /** Whole numbers, doubles, and yes or no: as they are. */
  | { kind: "as-is" }
  /** A double from a `real`: the shortest number that is the same `real`. */
  | { kind: "real" }
  /** A decimal of at most fifteen digits, in a double: its digits, with `scale` places. */
  | { kind: "digits"; scale: number }
  /** Eight bytes: a whole number of ten-thousandths, the highest byte first. */
  | { kind: "money" }
  | { kind: "text" }
  /** `char` and `nchar`, which the server fills up with blanks. */
  | { kind: "padded" }
  | { kind: "date" }
  | { kind: "time" }
  /** A wall-clock reading, given as the UTC moment with that reading. */
  | { kind: "local" }
  | { kind: "instant" }
  /** Its length only. */
  | { kind: "binary" }
  /** `sql_variant`: a value of any type, as its text. */
  | { kind: "variant" };

/** What a type of SQL Server's is to Novi. */
export interface ColumnType {
  baseType: BaseType;
  /** For a date and time, how it is stored. */
  temporalStorage: TemporalStorage | null;
  reading: Reading;
}

const type = (
  baseType: BaseType,
  reading: Reading,
  temporalStorage: TemporalStorage | null = null,
): ColumnType => ({ baseType, reading, temporalStorage });

const INTEGER = type("integer", { kind: "as-is" });
const TEXT = type("string", { kind: "text" });
const PADDED = type("string", { kind: "padded" });
const BINARY = type("binary", { kind: "binary" });
const LOCAL = type("datetime", { kind: "local" }, "local");
const JSON_TEXT = type("json", { kind: "text" });

/** The types whose name alone says what they are. */
const TYPES: Readonly<Record<string, ColumnType>> = {
  bit: type("boolean", { kind: "as-is" }),
  tinyint: INTEGER,
  smallint: INTEGER,
  int: INTEGER,
  bigint: INTEGER,
  float: type("float", { kind: "as-is" }),
  real: type("float", { kind: "real" }),
  smallmoney: type("decimal", { kind: "digits", scale: 4 }),
  money: type("decimal", { kind: "money" }),
  char: PADDED,
  nchar: PADDED,
  varchar: TEXT,
  nvarchar: TEXT,
  text: TEXT,
  ntext: TEXT,
  sysname: TEXT,
  xml: TEXT,
  uniqueidentifier: TEXT,
  date: type("date", { kind: "date" }, "date"),
  time: type("time", { kind: "time" }),
  datetime: LOCAL,
  smalldatetime: LOCAL,
  datetime2: LOCAL,
  datetimeoffset: type("datetime", { kind: "instant" }, "instant"),
  binary: BINARY,
  varbinary: BINARY,
  image: BINARY,
  timestamp: BINARY,
  rowversion: BINARY,
  geography: BINARY,
  geometry: BINARY,
  hierarchyid: BINARY,
  json: JSON_TEXT,
  // A list of numbers, which a client that does not ask for the type itself is sent as its JSON.
  vector: JSON_TEXT,
  sql_variant: type("unknown", { kind: "variant" }),
};

/** Digits a double holds of any decimal number. */
const DOUBLE_DIGITS = 15;

const DECIMAL = /^(?:decimal|numeric)\((\d+)(?:,\s*(\d+))?\)$/;

/** The digits a decimal type holds, in all and after the point; null for any other type. */
function decimalDigits(name: string): { precision: number; scale: number } | null {
  const [, precision, scale] = DECIMAL.exec(name) ?? [];
  return precision === undefined
    ? null
    : { precision: Number(precision), scale: Number(scale ?? 0) };
}

/**
 * What a type is to Novi, from its name as SQL Server writes it
 * (`nvarchar(50)`, `decimal(10,2)`, `datetime2(3)`), with or without a
 * collation after it. A type made in the database from an assembly holds
 * bytes; any other name is of no type Novi knows, read as text.
 */
export function columnType(name: string, assembly = false): ColumnType {
  const own = name.toLowerCase().replace(/ collate \w+$/, "");
  const decimal = decimalDigits(own);
  if (decimal !== null) return type("decimal", { kind: "digits", scale: decimal.scale });
  const known = TYPES[own.replace(/\(.*$/, "")];
  if (known !== undefined) return known;
  return assembly ? BINARY : type("unknown", { kind: "variant" });
}

/** The types with a length in characters or bytes, and how many bytes one character of each is. */
const LENGTHS: Readonly<Record<string, number>> = {
  char: 1,
  varchar: 1,
  binary: 1,
  varbinary: 1,
  nchar: 2,
  nvarchar: 2,
};

/** The types of time whose digits after the seconds are chosen. */
const SCALED = new Set(["time", "datetime2", "datetimeoffset"]);

/**
 * A column's type as SQL Server writes it, from how its catalog describes
 * one (`sys.columns`): `nvarchar(50) collate Latin1_General_100_CI_AS`,
 * `decimal(10,2)`, `datetime2(3)`. `length` is in bytes, and -1 for `max`.
 */
export function spelledType(
  name: string,
  length: number,
  precision: number,
  scale: number,
  collation: string | null,
): string {
  const own = name.toLowerCase();
  const width = LENGTHS[own];
  const spelled =
    width !== undefined
      ? `${own}(${length < 0 ? "max" : length / width})`
      : own === "decimal" || own === "numeric"
        ? `${own}(${precision},${scale})`
        : SCALED.has(own)
          ? `${own}(${scale})`
          : own;
  return collated(spelled, collation);
}

const collated = (name: string, collation: string | null): string =>
  collation === null || collation === "" ? name : `${name} collate ${collation}`;

/** One column of a result as the server describes it (`sp_describe_first_result_set`). */
export interface DescribedColumn {
  /** Null for a column with no name. */
  name: string | null;
  /** Its type as SQL Server writes it; null for one made from an assembly. */
  systemType: string | null;
  collation: string | null;
  /** The schema and name of a type made in the database, or of an assembly. */
  userSchema: string | null;
  userType: string | null;
}

/** A column of a result: what it is to Novi, and how the server is asked for it. */
export interface ResultColumn {
  /** The type as SQL Server writes it, with its collation. */
  databaseType: string;
  baseType: BaseType;
  reading: Reading;
  /** The type the server is asked to send it as, where the statement's result is retyped. */
  asked: string;
  /** Whether `asked` must be asked for, since `tedious` would not read the column exactly. */
  retyped: boolean;
}

/** A name written as T-SQL quotes one. */
export const quotedName = (name: string): string => `[${name.replaceAll("]", "]]")}]`;

/** The longest text a `decimal` has: 38 digits, a sign, a point, and the zero before it. */
const DECIMAL_TEXT = "varchar(41)";

/** The older types of long values, as what replaced them; a conversion the server makes by itself. */
const REPLACED: Readonly<Record<string, string>> = {
  text: "varchar(max)",
  ntext: "nvarchar(max)",
  image: "varbinary(max)",
  timestamp: "binary(8)",
  rowversion: "binary(8)",
};

/** A collation's name: letters, digits, and underscores. */
const COLLATION = /^\w+$/;

/**
 * A system type as the server spells one: its name, and what it holds
 * (`int`, `varchar(max)`, `datetime2(3)`, `decimal(10,2)`,
 * `vector(3, float16)`). It is written into the statement that retypes a
 * result, which binds and quotes everything else, so text of any other
 * shape is refused.
 */
const SYSTEM_TYPE = /^[a-z]\w*(?:\((?:max|\d+(?:, ?\w+)?)\))?$/;

/** What a described column is to Novi, and how it is asked for. */
export function resultColumn(described: DescribedColumn): ResultColumn {
  const { systemType, collation, userSchema, userType } = described;
  if (systemType === null) {
    // One made from an assembly: `sys.geography`, or one of the database's own.
    const name = userType ?? "unknown";
    const column = columnType(name, true);
    return {
      databaseType: name,
      baseType: column.baseType,
      reading: column.reading,
      asked: `${userSchema === null ? "" : `${quotedName(userSchema)}.`}${quotedName(name)}`,
      retyped: false,
    };
  }
  const own = systemType.toLowerCase();
  if (!SYSTEM_TYPE.test(own)) {
    throw new NoviError(
      "unsupported",
      `${described.name === null ? "A column" : `The column "${described.name}"`} of this query has a type Novi does not know. Convert it to another in the query, as in CAST(x AS nvarchar(100)), or leave it out.`,
    );
  }
  const column = columnType(own);
  const databaseType = collated(own, collation);
  const base = { databaseType, baseType: column.baseType };
  const decimal = decimalDigits(own);
  if (decimal !== null && decimal.precision > DOUBLE_DIGITS) {
    return { ...base, reading: { kind: "text" }, asked: DECIMAL_TEXT, retyped: true };
  }
  if (own === "money") {
    return { ...base, reading: column.reading, asked: "binary(8)", retyped: true };
  }
  const spelled = REPLACED[own] ?? own;
  return {
    ...base,
    reading: column.reading,
    asked:
      collation !== null && COLLATION.test(collation) ? `${spelled} COLLATE ${collation}` : spelled,
    retyped: false,
  };
}

/** The names the statement that retypes a result binds its own text under. */
export const RETYPED_TEXT = "novi_text";
export const RETYPED_PARAMS = "novi_params";

/**
 * The statement that runs another, bound as `@novi_text` with the
 * declarations of its values as `@novi_params`, and has the server send its
 * columns in the types `asked`. Each conversion is one SQL Server makes by
 * itself, and the statement runs as it is.
 */
export function retypedStatement(columns: readonly ResultColumn[], params: number): string {
  const values = Array.from({ length: params }, (_, index) => `, @p${index + 1} = @p${index + 1}`);
  const passed = params === 0 ? "" : `, @${RETYPED_PARAMS}${values.join("")}`;
  const types = columns.map((column, index) => `[c${index}] ${column.asked} NULL`);
  return `EXECUTE sys.sp_executesql @${RETYPED_TEXT}${passed} WITH RESULT SETS ((${types.join(", ")}))`;
}

/** Text at least this long is held in one byte a character where it can be. */
const LONG_TEXT = 1024;

/** A character past Latin-1, whose own a string can hold in a byte each. */
const PAST_LATIN1 = /[\u0100-\uffff]/;

/**
 * Text as short in memory as it can be: `tedious` makes a string of two
 * bytes a character whatever it holds, twice what the run's room counts for
 * most text.
 */
function compact(text: string): string {
  if (text.length < LONG_TEXT || PAST_LATIN1.test(text)) return text;
  return Buffer.from(text, "latin1").toString("latin1");
}

/**
 * The shortest number that is the same `real`: 0.1, not the
 * 0.10000000149011612 its four bytes are as a double. Nine digits tell any
 * two apart.
 */
export function shortestReal(value: number): number {
  for (let digits = 6; digits < 9; digits++) {
    const shorter = Number(value.toPrecision(digits));
    if (Math.fround(shorter) === value) return shorter;
  }
  return Number(value.toPrecision(9));
}

/** The digits of a whole number of ten-thousandths, as `money` is written: four places. */
function tenThousandths(value: bigint): string {
  const digits = (value < 0n ? -value : value).toString().padStart(5, "0");
  return `${value < 0n ? "-" : ""}${digits.slice(0, -4)}.${digits.slice(-4)}`;
}

/** What was given where a type's values are something else: the driver and its client disagree. */
const unread = (kind: string): NoviError =>
  new NoviError(
    "internal",
    `Novi could not read a value of this result (${kind}). Leave its column out, and report this.`,
  );

const moment = (value: unknown, kind: string): string => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw unread(kind);
};

/** The text of a `sql_variant`'s value, whatever type it holds. */
function variantText(value: unknown): DriverValue {
  if (typeof value === "string") return compact(value);
  if (value instanceof Date) return value.toISOString().slice(0, 23).replace("T", " ");
  if (value instanceof Uint8Array) return binaryText(value.byteLength);
  return String(value);
}

/**
 * A value as `tedious` gives it, handed over as `reading` says. `longest`
 * is where the server was told to cut long values, in bytes
 * (`textSizeFor`): binary of that length may have been cut, and only its
 * least size is known.
 */
export function driverValue(value: unknown, reading: Reading, longest: number): DriverValue {
  if (value === null || value === undefined) return null;
  switch (reading.kind) {
    case "as-is":
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "string")
        return value;
      break;
    case "real":
      if (typeof value === "number") return shortestReal(value);
      break;
    case "digits":
      if (typeof value === "number") return value.toFixed(reading.scale);
      break;
    case "money":
      if (Buffer.isBuffer(value) && value.length === 8)
        return tenThousandths(value.readBigInt64BE());
      break;
    case "text":
      if (typeof value === "string") return compact(value);
      break;
    case "padded":
      if (typeof value === "string") return value.replace(/ +$/, "");
      break;
    case "date":
      return moment(value, reading.kind).slice(0, 10);
    case "time":
      // As other engines write one: with a fraction of a second only where it has one.
      return moment(value, reading.kind)
        .slice(11, 23)
        .replace(/\.?0+$/, "");
    case "local":
      return moment(value, reading.kind).slice(0, 23).replace("T", " ");
    case "instant":
      return moment(value, reading.kind);
    case "binary":
      if (value instanceof Uint8Array) {
        return value.byteLength >= longest
          ? { oversize: value.byteLength }
          : { byteLength: value.byteLength };
      }
      break;
    case "variant":
      return variantText(value);
  }
  throw unread(reading.kind);
}

/** The most `SET TEXTSIZE` takes: two gigabytes, which is no limit. */
export const NO_TEXT_SIZE = 2_147_483_647;

/**
 * Where the server is told to cut each long value (`SET TEXTSIZE`, in
 * bytes), for a run that may take `most` bytes of one. A character is two
 * bytes of `nvarchar`, and one of `varchar`: a value cut here is longer
 * than `most` in either, so the run ends at it and never shows it whole.
 */
export function textSizeFor(most: number): number {
  return most >= (NO_TEXT_SIZE - 2) / 2 ? NO_TEXT_SIZE : 2 * Math.max(0, Math.ceil(most)) + 2;
}

/** The types of `tedious` a value is bound as, by name. */
export type BoundType = "Bit" | "Int" | "BigInt" | "Float" | "NVarChar" | "VarBinary";

/** A bound value: the type it is sent as, and declared as to the statement. */
export interface BoundValue {
  type: BoundType;
  value: string | number | boolean | Buffer | null;
  /** The length it is sent with, for text and bytes. */
  length?: number;
  /** Its type in the statement's declarations. */
  declared: string;
}

/** The length `tedious` sends text and bytes without a limit with. */
const NO_LENGTH = 65_535;
/** The longest `nvarchar` in characters, and the longest `varbinary` in bytes, that is not `max`. */
const TEXT_LENGTH = 4_000;
const BYTES_LENGTH = 8_000;
/** The smallest double SQL Server's `float` holds: nothing between it and zero. */
const LEAST_FLOAT = 2.2250738585072014e-308;

/**
 * Text, declared at one of two lengths, so that statements that differ
 * only in a value's length are one statement to the server, planned once.
 */
const boundText = (value: string | null): BoundValue =>
  value !== null && value.length > TEXT_LENGTH
    ? { type: "NVarChar", value, length: NO_LENGTH, declared: "nvarchar(max)" }
    : { type: "NVarChar", value, length: TEXT_LENGTH, declared: `nvarchar(${TEXT_LENGTH})` };

function boundInteger(value: SqlParam): BoundValue {
  if (value === null) return { type: "Int", value, declared: "int" };
  if (typeof value === "string" && !/^-?\d{1,38}$/.test(value)) return boundText(value);
  const whole = BigInt(value);
  if (BigInt.asIntN(32, whole) === whole) {
    return { type: "Int", value: Number(whole), declared: "int" };
  }
  if (BigInt.asIntN(64, whole) === whole) {
    return { type: "BigInt", value: whole.toString(), declared: "bigint" };
  }
  return boundText(whole.toString());
}

function boundNumber(value: SqlParam): BoundValue {
  if (typeof value === "string") return boundText(value);
  if (value === null) return { type: "Float", value, declared: "float" };
  const number = Number(value);
  if (!Number.isFinite(number)) {
    throw new NoviError(
      "invalid-query",
      "SQL Server holds no infinite numbers. Compare with a number.",
    );
  }
  return { type: "Float", value: Math.abs(number) < LEAST_FLOAT ? 0 : number, declared: "float" };
}

/** The table of a zone's changes, as the dialect writes one: bytes, as hexadecimal digits. */
function boundZone(value: SqlParam): BoundValue {
  if (value !== null && (typeof value !== "string" || !/^(?:[0-9a-f]{2})*$/i.test(value))) {
    throw new NoviError(
      "internal",
      "A zone's changes were not given as SQL Server's dialect writes them.",
    );
  }
  const bytes = value === null ? null : Buffer.from(value, "hex");
  return bytes !== null && bytes.length > BYTES_LENGTH
    ? { type: "VarBinary", value: bytes, length: NO_LENGTH, declared: "varbinary(max)" }
    : {
        type: "VarBinary",
        value: bytes,
        length: BYTES_LENGTH,
        declared: `varbinary(${BYTES_LENGTH})`,
      };
}

/** A value of the compiler's, or of a SQL question's tag, as it is bound: by its kind, and by what it is where the kind is not known. */
export function boundValue(value: SqlParam, kind: ParamKind | undefined): BoundValue {
  switch (kind) {
    case "integer":
      return typeof value === "number" && !Number.isInteger(value)
        ? boundNumber(value)
        : boundInteger(value);
    case "number":
      return boundNumber(value);
    case "boolean":
      return typeof value === "string"
        ? boundText(value)
        : { type: "Bit", value: value === null ? null : Boolean(value), declared: "bit" };
    case "zone":
      return boundZone(value);
    case undefined:
      if (typeof value === "boolean") return boundValue(value, "boolean");
      if (typeof value === "number") return boundValue(value, "integer");
      return boundText(value);
    default:
      return boundText(value === null ? null : String(value));
  }
}

/** The declarations of a statement's values, `@p1` on, as `sp_executesql` reads them. */
export const declarations = (values: readonly BoundValue[]): string =>
  values.map((value, index) => `@p${index + 1} ${value.declared}`).join(", ");
