import { type BaseType, NoviError, type ParamKind, type TemporalStorage } from "@novi/core/engine";
import { binaryText } from "../../batch-bytes.ts";
import type { DriverValue, SqlParam } from "../../types.ts";
import { VariantValue } from "./exact-values.ts";

/**
 * SQL Server's types: what each is to Novi, how `tedious` gives its values
 * and what they are handed over as, and how a bound value is declared.
 *
 * Exact numbers (`decimal`, `numeric`, `money`) arrive as their digits, and
 * a value of an `sql_variant` with the type it has (`exact-values.ts`).
 *
 * A statement is described before it runs, and a result is read by its
 * description only where it is the result described: `isAsDescribed` holds
 * the names and types the server sends with the rows to it.
 */

/** How a column's values, as `tedious` gives them, are handed over. */
export type Reading =
  /** Whole numbers, doubles, and yes or no: as they are. */
  | { kind: "as-is" }
  /** A double from a `real`: the shortest number that is the same `real`. */
  | { kind: "real" }
  /** An exact number, as its digits; a double in its place is refused, not shown. */
  | { kind: "exact" }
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
  /** An `sql_variant`'s value, of any type: as its text. */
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
const EXACT = type("decimal", { kind: "exact" });

/** The types whose name alone says what they are. */
const TYPES: Readonly<Record<string, ColumnType>> = {
  bit: type("boolean", { kind: "as-is" }),
  tinyint: INTEGER,
  smallint: INTEGER,
  int: INTEGER,
  bigint: INTEGER,
  float: type("float", { kind: "as-is" }),
  real: type("float", { kind: "real" }),
  smallmoney: EXACT,
  money: EXACT,
  decimal: EXACT,
  numeric: EXACT,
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

/**
 * What a type is to Novi, from its name as SQL Server writes it
 * (`nvarchar(50)`, `decimal(10,2)`, `datetime2(3)`), with or without a
 * collation after it. A type made in the database from an assembly holds
 * bytes; any other name is of no type Novi knows, read as text.
 */
export function columnType(name: string, assembly = false): ColumnType {
  const own = name.toLowerCase().replace(/ collate \w+$/, "");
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
  /** The name of a type made in the database, or of an assembly. */
  userType: string | null;
}

/** A column of a result: what it is to Novi. */
export interface ResultColumn {
  /** The type as SQL Server writes it, with its collation; an assembly's by its own name. */
  databaseType: string;
  baseType: BaseType;
  reading: Reading;
}

/** What a described column is to Novi. */
export function resultColumn({ systemType, collation, userType }: DescribedColumn): ResultColumn {
  const assembled = systemType === null;
  const own = assembled ? (userType ?? "unknown") : systemType.toLowerCase();
  const { baseType, reading } = columnType(own, assembled);
  return { databaseType: collated(own, assembled ? null : collation), baseType, reading };
}

/** A column as the server names it with a statement's rows, and as `tedious` hands it on. */
export interface SentColumn {
  colName: string;
  type: { name: string };
  dataLength?: number | undefined;
  precision?: number | undefined;
  scale?: number | undefined;
  udtInfo?: { typeName: string } | undefined;
}

/** Types sent with a length of their own, by the bytes of one: `IntN` of 8 bytes is a `bigint`. */
const SIZED: Readonly<Record<string, Readonly<Record<number, string>>>> = {
  IntN: { 1: "tinyint", 2: "smallint", 4: "int", 8: "bigint" },
  FloatN: { 4: "real", 8: "float" },
  MoneyN: { 4: "smallmoney", 8: "money" },
  DateTimeN: { 4: "smalldatetime", 8: "datetime" },
};

/** The names `tedious` has for types sent under more than one. */
const SENT: Readonly<Record<string, string>> = {
  BitN: "bit",
  DecimalN: "decimal",
  NumericN: "decimal",
  Variant: "sql_variant",
};

/** What a length is where a value may be of any (`varchar(max)`). */
const ANY_LENGTH = 0xffff;

/** The type a column was sent as, spelled as `comparable` spells a described one. */
function sentType({ type, dataLength = 0, precision, scale, udtInfo }: SentColumn): string {
  if (type.name === "UDT") return `assembly ${(udtInfo?.typeName ?? "").toLowerCase()}`;
  const own = SIZED[type.name]?.[dataLength] ?? SENT[type.name] ?? type.name.toLowerCase();
  const width = LENGTHS[own];
  if (width !== undefined) {
    return `${own}(${dataLength === ANY_LENGTH ? "max" : dataLength / width})`;
  }
  if (own === "decimal") return `${own}(${precision},${scale})`;
  return SCALED.has(own) ? `${own}(${scale})` : own;
}

/** What a described type is sent as, where it is another; the types of long values are read alike. */
const SENT_AS: Readonly<Record<string, readonly string[]>> = {
  text: ["text", "varchar(max)"],
  ntext: ["ntext", "nvarchar(max)"],
  image: ["image", "varbinary(max)"],
  timestamp: ["timestamp", "binary(8)"],
  rowversion: ["timestamp", "binary(8)"],
  sysname: ["nvarchar(128)"],
  // A client that does not ask for these is sent their text.
  json: ["json", "varchar(max)", "nvarchar(max)"],
  vector: ["vector", "varchar(max)", "nvarchar(max)"],
};

/** The types a column described so may be sent as; none for a type Novi does not know, whose values nothing can be held to. */
function comparable({ systemType, userType }: DescribedColumn): readonly string[] {
  if (systemType === null) return [`assembly ${(userType ?? "").toLowerCase()}`];
  const [, own = "", held] =
    /^(\w+)(?:\(([^)]*)\))?$/.exec(systemType.toLowerCase().replace(/\s+/g, "")) ?? [];
  const others = SENT_AS[own];
  if (others !== undefined) return others;
  if (TYPES[own] === undefined) return [];
  // A type written without what it holds has what SQL Server gives it then.
  if (own === "decimal" || own === "numeric") {
    const [precision, scale = "0"] = (held ?? "18").split(",");
    return [`decimal(${precision},${scale})`];
  }
  if (SCALED.has(own)) return [`${own}(${held ?? "7"})`];
  return [LENGTHS[own] === undefined ? own : `${own}(${held ?? "1"})`];
}

/** The first column of a type Novi does not know, if there is one: its values could not be told from another type's. */
export const ofUnknownType = (described: readonly DescribedColumn[]): DescribedColumn | undefined =>
  described.find((column) => comparable(column).length === 0);

/**
 * Whether what the server sends with a statement's rows is what it described
 * the statement to give: the same columns, in the same order, by name and by
 * type. It is not where a table or a view the statement reads was changed
 * between the two, nor where a column is of a type Novi does not know
 * (`ofUnknownType`).
 */
export function isAsDescribed(
  described: readonly DescribedColumn[],
  sent: readonly SentColumn[],
): boolean {
  return (
    described.length === sent.length &&
    described.every((column, index) => {
      const own = sent[index] as SentColumn;
      return (column.name ?? "") === own.colName && comparable(column).includes(sentType(own));
    })
  );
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

/** What was given where a type's values are something else: the driver and its client disagree. */
const unread = (kind: string): NoviError =>
  new NoviError(
    "internal",
    `Novi could not read a value of this result (${kind}). Leave its column out, and report this.`,
  );

/** An exact number as its digits. */
const DIGITS = /^-?\d+(?:\.\d+)?$/;

const moment = (value: unknown, kind: string): string => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  throw unread(kind);
};

/** The text of a value whose column does not say its type: of an `sql_variant`'s, as a column of the type it has shows it. */
function variantText(value: unknown): string {
  if (typeof value === "string") return compact(value);
  if (value instanceof Uint8Array) return binaryText(value.byteLength);
  if (!(value instanceof VariantValue)) throw unread("variant");
  const { type, value: own } = value;
  return own instanceof Uint8Array
    ? binaryText(own.byteLength)
    : String(driverValue(own, columnType(type).reading, Number.POSITIVE_INFINITY));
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
    case "exact":
      if (typeof value === "string" && DIGITS.test(value)) return value;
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
