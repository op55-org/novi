import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/** The protocol's type codes (`FieldPacket.columnType`) that Novi tells apart. */
const T = {
  DECIMAL: 0x00,
  TINY: 0x01,
  SHORT: 0x02,
  LONG: 0x03,
  FLOAT: 0x04,
  DOUBLE: 0x05,
  TIMESTAMP: 0x07,
  LONGLONG: 0x08,
  INT24: 0x09,
  DATE: 0x0a,
  TIME: 0x0b,
  DATETIME: 0x0c,
  YEAR: 0x0d,
  NEWDATE: 0x0e,
  VARCHAR: 0x0f,
  BIT: 0x10,
  JSON: 0xf5,
  NEWDECIMAL: 0xf6,
  ENUM: 0xf7,
  SET: 0xf8,
  TINY_BLOB: 0xf9,
  MEDIUM_BLOB: 0xfa,
  LONG_BLOB: 0xfb,
  BLOB: 0xfc,
  VAR_STRING: 0xfd,
  STRING: 0xfe,
  GEOMETRY: 0xff,
} as const;

/** The protocol's column flags (`FieldPacket.flags`) that Novi reads. */
const FLAG = { UNSIGNED: 0x20, ZEROFILL: 0x40, ENUM: 0x100, SET: 0x800 } as const;

/** The character set number the server gives binary strings and blobs. */
const BINARY_CHARSET = 63;

/**
 * How a column's values are handed over, decided by its type and never by
 * what a value looks like: text is passed on as it is, whatever it holds.
 *
 * | Reading | Values |
 * | --- | --- |
 * | `as-is` | numbers, text, and JSON as the client gives them |
 * | `date`, `local`, `instant` | a `DATE`, `DATETIME`, or `TIMESTAMP`; one that names no day (`namesADay`) is missing |
 * | `flag` | a `BIT(1)`, as true or false |
 * | `bits` | a wider `BIT`, as a whole number |
 * | `binary` | binary text, blobs, and geometry: their length only |
 */
export type Reading = "as-is" | "date" | "local" | "instant" | "flag" | "bits" | "binary";

/** What a result column holds, as the protocol describes it. */
export interface MysqlField {
  columnType?: number | undefined;
  columnLength?: number | undefined;
  /** Places after the point, for a decimal. */
  decimals?: number | undefined;
  characterSet?: number | undefined;
  flags?: number | string[] | undefined;
}

/** A result column's base type, how its values are read, and its type named as the server names it. */
export interface FieldType {
  baseType: BaseType;
  reading: Reading;
  name: string;
}

const field = (baseType: BaseType, name: string, reading: Reading = "as-is"): FieldType => ({
  baseType,
  reading,
  name,
});

/**
 * A decimal column's type with its digits, so a dialect can work out the
 * digits arithmetic on it needs: the protocol gives a decimal's length as
 * its digits, one for a sign unless it is unsigned, and one for a point
 * where it has places. `decimal` where they are not given.
 */
function decimalType(column: MysqlField, unsigned: boolean): string {
  const { columnLength: length, decimals: scale } = column;
  if (length === undefined || scale === undefined) return "decimal";
  const precision = length - (scale > 0 ? 1 : 0) - (unsigned ? 0 : 1);
  const fits = precision >= 1 && precision <= 65 && scale >= 0 && scale <= precision;
  return fits ? `decimal(${precision},${scale})` : "decimal";
}

/**
 * A result column's type. The name is the server's for the type, with
 * `unsigned` where the column is, so a dialect reading it (a native
 * question's columns) knows what a table's column would have told it. A
 * text column's character set is not part of the name: the protocol gives
 * the result's, not the column's.
 *
 * A `TINYINT` of one digit is true or false where the product's catalog names
 * its column so too: an unsigned one only with `unsignedFlags`
 * (`MysqlFamilyServer`), or a question over the table and one written by hand
 * would read its 255 as different things.
 */
export function mysqlFieldType(column: MysqlField, unsignedFlags = true): FieldType {
  const flags = typeof column.flags === "number" ? column.flags : 0;
  const unsigned = (flags & FLAG.UNSIGNED) !== 0 ? " unsigned" : "";
  const binary = column.characterSet === BINARY_CHARSET;
  switch (column.columnType) {
    case T.TINY:
      // BOOLEAN is TINYINT(1).
      return column.columnLength === 1 &&
        (unsignedFlags || unsigned === "" || (flags & FLAG.ZEROFILL) !== 0)
        ? field("boolean", "tinyint(1)")
        : field("integer", `tinyint${unsigned}`);
    case T.SHORT:
      return field("integer", `smallint${unsigned}`);
    case T.INT24:
      return field("integer", `mediumint${unsigned}`);
    case T.LONG:
      return field("integer", `int${unsigned}`);
    case T.LONGLONG:
      return field("integer", `bigint${unsigned}`);
    case T.YEAR:
      return field("integer", "year");
    case T.DECIMAL:
    case T.NEWDECIMAL:
      return field("decimal", `${decimalType(column, unsigned !== "")}${unsigned}`);
    case T.FLOAT:
      return field("float", "float");
    case T.DOUBLE:
      return field("float", "double");
    case T.BIT:
      return column.columnLength === 1
        ? field("boolean", "bit(1)", "flag")
        : field("integer", `bit(${column.columnLength ?? 64})`, "bits");
    case T.TIMESTAMP:
      return field("datetime", "timestamp", "instant");
    case T.DATETIME:
      return field("datetime", "datetime", "local");
    case T.DATE:
    case T.NEWDATE:
      return field("date", "date", "date");
    case T.TIME:
      return field("time", "time");
    case T.JSON:
      return field("json", "json");
    case T.ENUM:
      return field("string", "enum");
    case T.SET:
      return field("string", "set");
    case T.STRING:
      if ((flags & FLAG.ENUM) !== 0) return field("string", "enum");
      if ((flags & FLAG.SET) !== 0) return field("string", "set");
      return binary ? field("binary", "binary", "binary") : field("string", "char");
    case T.VARCHAR:
    case T.VAR_STRING:
      return binary ? field("binary", "varbinary", "binary") : field("string", "varchar");
    case T.TINY_BLOB:
    case T.MEDIUM_BLOB:
    case T.LONG_BLOB:
    case T.BLOB:
      return binary ? field("binary", "blob", "binary") : field("string", "text");
    case T.GEOMETRY:
      return field("binary", "geometry", "binary");
    default:
      return field("unknown", `type ${column.columnType ?? "?"}`);
  }
}

const GEOMETRY = new Set([
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection",
  "geomcollection",
]);

/**
 * The base type and time storage of a table's column, from
 * `information_schema.COLUMNS` (`DATA_TYPE` and `COLUMN_TYPE`).
 */
export function mysqlColumnType(
  dataType: string,
  columnType: string,
): { baseType: BaseType; temporalStorage: TemporalStorage | null } {
  const plain = (baseType: BaseType) => ({ baseType, temporalStorage: null });
  const data = dataType.toLowerCase();
  if (data === "tinyint" && /^tinyint\(1\)/i.test(columnType)) return plain("boolean");
  if (data === "bit") return plain(/^bit\(1\)/i.test(columnType) ? "boolean" : "integer");
  if (GEOMETRY.has(data)) return plain("binary");
  switch (data) {
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "int":
    case "integer":
    case "bigint":
    case "year":
      return plain("integer");
    case "decimal":
    case "numeric":
      return plain("decimal");
    case "float":
    case "double":
    case "real":
      return plain("float");
    case "date":
      return { baseType: "date", temporalStorage: "date" };
    case "datetime":
      return { baseType: "datetime", temporalStorage: "local" };
    case "timestamp":
      return { baseType: "datetime", temporalStorage: "instant" };
    case "time":
      return plain("time");
    case "json":
      return plain("json");
    case "char":
    case "varchar":
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
    case "enum":
    case "set":
    case "uuid":
    case "inet4":
    case "inet6":
      return plain("string");
    case "binary":
    case "varbinary":
    case "tinyblob":
    case "blob":
    case "mediumblob":
    case "longblob":
      return plain("binary");
    default:
      return plain("unknown");
  }
}

/**
 * A table column's type as Novi names it: the server's `COLUMN_TYPE`, and
 * for text its character set and collation, which the dialect reads to
 * compare a value with the column as stored.
 */
export function mysqlDatabaseType(
  columnType: string,
  characterSet: string | null,
  collation: string | null,
): string {
  return characterSet === null || collation === null
    ? columnType
    : `${columnType} character set ${characterSet} collate ${collation}`;
}

/** A date as the server writes it: its year, month, and day. */
const DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})/;

/** The days of each month of a year that is not a leap year. */
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Whether a date the server wrote names a day: a year from 1, a month, and
 * a day the month has, leap years by the Gregorian rule. Where its SQL mode
 * lets it, a server holds the zero date (`0000-00-00`), a zero month or day
 * (`2024-00-10`, `2024-05-00`), and, with `ALLOW_INVALID_DATES`, a day the
 * month does not have (`2024-02-31`); none of them is a day, and none may
 * become another. The family's dialect checks the same in SQL, so a
 * question reads them as the driver does.
 */
export function namesADay(text: string): boolean {
  const found = DATE_PARTS.exec(text);
  if (found === null) return false;
  const [year, month, day] = [Number(found[1]), Number(found[2]), Number(found[3])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : MONTH_DAYS[month - 1];
  return year >= 1 && days !== undefined && day >= 1 && day <= days;
}

/**
 * A value as `collect` takes it, read as its column's type says (`Reading`).
 * Dates arrive as text (`dateStrings`), big numbers as text
 * (`bigNumberStrings`). A `TIMESTAMP` is read with the session in UTC, so it
 * gets a `Z`. A date that names no day is missing.
 */
export function mysqlValue(value: unknown, reading: Reading): DriverValue {
  if (value === null || value === undefined) return null;
  switch (reading) {
    case "date":
    case "local":
    case "instant":
      if (typeof value !== "string") break;
      if (!namesADay(value)) return null;
      return reading === "instant" ? `${value}Z` : value;
    case "flag":
      if (value instanceof Uint8Array) return value.some((byte) => byte !== 0);
      break;
    case "bits":
      if (value instanceof Uint8Array) {
        let bits = 0n;
        for (const byte of value) bits = (bits << 8n) | BigInt(byte);
        return bits <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bits) : bits.toString();
      }
      break;
    case "binary":
    case "as-is":
      break;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") return value;
  // Binary goes on as its length only.
  if (value instanceof Uint8Array) return { byteLength: value.byteLength };
  return JSON.stringify(value);
}
