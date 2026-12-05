import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/** MySQL's protocol type codes (`FieldPacket.columnType`) that Novi tells apart. */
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
} as const;

/** The character set number MySQL gives binary strings and blobs. */
const BINARY_CHARSET = 63;

/** What a result column holds, from its protocol type, length, and character set. */
export interface MysqlField {
  columnType?: number | undefined;
  columnLength?: number | undefined;
  characterSet?: number | undefined;
}

/** How a result column's values are read: its base type, and whether it is a `TIMESTAMP` (an instant). */
export function mysqlFieldType(field: MysqlField): {
  baseType: BaseType;
  instant: boolean;
  name: string;
} {
  const binary = field.characterSet === BINARY_CHARSET;
  switch (field.columnType) {
    case T.TINY:
      // BOOLEAN is TINYINT(1).
      return field.columnLength === 1
        ? { baseType: "boolean", instant: false, name: "tinyint(1)" }
        : { baseType: "integer", instant: false, name: "tinyint" };
    case T.SHORT:
    case T.LONG:
    case T.INT24:
    case T.LONGLONG:
    case T.YEAR:
      return { baseType: "integer", instant: false, name: "integer" };
    case T.DECIMAL:
    case T.NEWDECIMAL:
      return { baseType: "decimal", instant: false, name: "decimal" };
    case T.FLOAT:
    case T.DOUBLE:
      return { baseType: "float", instant: false, name: "double" };
    case T.TIMESTAMP:
      return { baseType: "datetime", instant: true, name: "timestamp" };
    case T.DATETIME:
      return { baseType: "datetime", instant: false, name: "datetime" };
    case T.DATE:
    case T.NEWDATE:
      return { baseType: "date", instant: false, name: "date" };
    case T.TIME:
      return { baseType: "time", instant: false, name: "time" };
    case T.JSON:
      return { baseType: "json", instant: false, name: "json" };
    case T.VARCHAR:
    case T.VAR_STRING:
    case T.STRING:
    case T.TINY_BLOB:
    case T.MEDIUM_BLOB:
    case T.LONG_BLOB:
    case T.BLOB:
      return binary
        ? { baseType: "binary", instant: false, name: "blob" }
        : { baseType: "string", instant: false, name: "text" };
    case T.ENUM:
    case T.SET:
      return { baseType: "string", instant: false, name: "enum" };
    default:
      return { baseType: "unknown", instant: false, name: `type ${field.columnType ?? "?"}` };
  }
}

/** The base type and time storage of a column, from `information_schema.COLUMNS`. */
export function mysqlColumnType(
  dataType: string,
  columnType: string,
): { baseType: BaseType; temporalStorage: TemporalStorage | null } {
  const plain = (baseType: BaseType) => ({ baseType, temporalStorage: null });
  const data = dataType.toLowerCase();
  if (data === "tinyint" && /^tinyint\(1\)/i.test(columnType)) return plain("boolean");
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

const ZERO_DATE = /^0000-00-00/;

/**
 * A value as `collect` takes it. Dates arrive as text (`dateStrings`), big
 * numbers as text (`bigNumberStrings`). A `TIMESTAMP` is read with the
 * session in UTC, so it gets a `Z`; MySQL's zero date means no date.
 */
export function mysqlValue(value: unknown, instant: boolean): DriverValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    if (ZERO_DATE.test(value)) return null;
    return instant ? `${value}Z` : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return value;
  }
  // Binary goes on as its length only.
  if (value instanceof Uint8Array) return { byteLength: value.byteLength };
  return JSON.stringify(value);
}
