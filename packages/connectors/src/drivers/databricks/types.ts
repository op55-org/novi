import type { BaseType, ParamKind, TemporalStorage } from "@novi/core";
import { plainDecimal } from "../../keep.ts";
import type { DriverValue } from "../../types.ts";

/**
 * Databricks' types, as its catalog (`full_data_type`) and its results
 * (`type_text`) name them, and how a value of each arrives: with
 * `JSON_ARRAY` results, every value that is not missing is a string
 * ("Statement Execution API", `format`). What the string of a time, binary
 * content, or a nested value looks like is not documented; what is read of
 * one says so below.
 */

/**
 * A type as Novi keeps it: in capitals, without blanks after commas. The
 * names a person gave (a collation's, the fields of a structure) keep
 * their case.
 */
export function databricksType(type: string): string {
  const trimmed = type.trim();
  // A nested type holds the names of its fields.
  if (trimmed.includes("<")) return trimmed;
  const collated = /^(.*?)\s+COLLATE\s+(\S+)$/i.exec(trimmed);
  if (collated !== null) return `${databricksType(collated[1] ?? "")} COLLATE ${collated[2]}`;
  return trimmed
    .toUpperCase()
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ",");
}

const BASE_TYPES: Readonly<Record<string, BaseType>> = {
  TINYINT: "integer",
  BYTE: "integer",
  SMALLINT: "integer",
  SHORT: "integer",
  INT: "integer",
  INTEGER: "integer",
  BIGINT: "integer",
  LONG: "integer",
  DECIMAL: "decimal",
  DEC: "decimal",
  NUMERIC: "decimal",
  FLOAT: "float",
  REAL: "float",
  DOUBLE: "float",
  STRING: "string",
  VARCHAR: "string",
  CHAR: "string",
  CHARACTER: "string",
  BOOLEAN: "boolean",
  DATE: "date",
  TIMESTAMP: "datetime",
  TIMESTAMP_LTZ: "datetime",
  TIMESTAMP_NTZ: "datetime",
  TIME: "time",
  BINARY: "binary",
  ARRAY: "json",
  MAP: "json",
  STRUCT: "json",
  VARIANT: "json",
  OBJECT: "json",
};

/** A type's own name, without its digits, collation, or fields. */
const nameOf = (type: string): string => (/^\w+/.exec(type)?.[0] ?? "").toUpperCase();

/** What Novi treats a type as; `unknown` (its text) for an interval, a place, or one it does not know. */
export const databricksBaseType = (type: string): BaseType =>
  Object.hasOwn(BASE_TYPES, nameOf(type)) ? (BASE_TYPES[nameOf(type)] as BaseType) : "unknown";

/** How a column of the type stores a time. */
export function databricksTemporalStorage(type: string): TemporalStorage | null {
  switch (nameOf(type)) {
    case "DATE":
      return "date";
    case "TIMESTAMP":
    case "TIMESTAMP_LTZ":
      return "instant";
    case "TIMESTAMP_NTZ":
      return "local";
    default:
      return null;
  }
}

/** Whether values of the type are instants, whose text may need the session's zone to read (`zoned`). */
export const isInstant = (type: string): boolean => databricksTemporalStorage(type) === "instant";

/** Whether an instant's text says its own offset. */
export const zoned = (text: string): boolean =>
  /:\d{2}(?:\.\d+)?\s*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(text);

const asWritten = (text: string): DriverValue => text;

/** How the text of a type's value is read. */
export function databricksReader(type: string): (text: string) => DriverValue {
  switch (databricksBaseType(type)) {
    case "integer":
      // Up to 15 digits every whole number is a double; past them it stays its digits.
      return (text) => (text.length <= 15 ? Number(text) : text);
    case "float":
      // As the 32-bit float it is, not the double nearest its text.
      return nameOf(type) === "DOUBLE" ? Number : (text) => Math.fround(Number(text));
    case "decimal":
      // Plain digits, whichever notation the service writes a small one in.
      return (text) => (/e/i.test(text) ? (plainDecimal(text) ?? text) : text);
    case "boolean":
      return (text) => text.toLowerCase() === "true";
    case "datetime":
      // An instant without an offset is a reading of UTC's clock, which the driver makes sure of
      // first; a reading without a zone is not made an instant by how it is written.
      return isInstant(type)
        ? (text) => (zoned(text) ? text : `${text}Z`)
        : (text) => text.replace(/Z$/i, "");
    case "binary":
      return binaryLength;
    default:
      return asWritten;
  }
}

/**
 * The length of binary content from its text, read as base64, the one
 * encoding of bytes JSON has a convention of; the content itself is never
 * handed over.
 */
function binaryLength(text: string): DriverValue {
  return { byteLength: Buffer.byteLength(text, "base64") };
}

/**
 * The type each kind of bound value is declared as. Exact digits are sent
 * as text, which the statement casts where it holds them (the dialect's
 * `bind`), so a number of 38 digits is never a double on the way.
 */
const PARAM_TYPES: Readonly<Record<ParamKind, string | null>> = {
  text: "STRING",
  zone: "STRING",
  exact: "STRING",
  integer: "BIGINT",
  number: "DOUBLE",
  boolean: "BOOLEAN",
  date: "DATE",
  local: "TIMESTAMP_NTZ",
  instant: "TIMESTAMP",
  // The API takes no arrays: the dialect binds a list's values one by one.
  list: null,
};

/** The type a bound value is declared as; null for a kind the API takes no value of. */
export const paramType = (kind: ParamKind): string | null => PARAM_TYPES[kind];
