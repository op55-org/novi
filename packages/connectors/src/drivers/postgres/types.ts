import type { BaseType, TemporalStorage } from "@novi/core";
import type { CsvKind } from "./csv-rows.ts";

/**
 * PostgreSQL's built-in types by OID: their names and base types. Values are
 * read as text and parsed here, so results depend neither on the server
 * process's zone nor on `pg`'s defaults, and lose no precision.
 */
const BUILTIN: Record<number, { name: string; baseType: BaseType }> = {
  16: { name: "bool", baseType: "boolean" },
  17: { name: "bytea", baseType: "binary" },
  18: { name: "char", baseType: "string" },
  19: { name: "name", baseType: "string" },
  20: { name: "int8", baseType: "integer" },
  21: { name: "int2", baseType: "integer" },
  23: { name: "int4", baseType: "integer" },
  25: { name: "text", baseType: "string" },
  26: { name: "oid", baseType: "integer" },
  114: { name: "json", baseType: "json" },
  142: { name: "xml", baseType: "string" },
  650: { name: "cidr", baseType: "string" },
  700: { name: "float4", baseType: "float" },
  701: { name: "float8", baseType: "float" },
  790: { name: "money", baseType: "unknown" },
  829: { name: "macaddr", baseType: "string" },
  869: { name: "inet", baseType: "string" },
  1042: { name: "bpchar", baseType: "string" },
  1043: { name: "varchar", baseType: "string" },
  1082: { name: "date", baseType: "date" },
  1083: { name: "time", baseType: "time" },
  1114: { name: "timestamp", baseType: "datetime" },
  1184: { name: "timestamptz", baseType: "datetime" },
  1186: { name: "interval", baseType: "unknown" },
  1266: { name: "timetz", baseType: "time" },
  1560: { name: "bit", baseType: "unknown" },
  1562: { name: "varbit", baseType: "unknown" },
  1700: { name: "numeric", baseType: "decimal" },
  2950: { name: "uuid", baseType: "string" },
  3802: { name: "jsonb", baseType: "json" },
};

/** The base type of a type by OID; `category` (`pg_type.typcategory`) decides for types not built in. */
export function postgresBaseType(oid: number, category?: string): BaseType {
  const known = BUILTIN[oid];
  if (known !== undefined) return known.baseType;
  switch (category) {
    case "E":
    case "S":
    case "I":
      return "string";
    case "N":
      return "decimal";
    case "B":
      return "boolean";
    default:
      // Arrays, ranges, composites, and extension types travel as their text.
      return "unknown";
  }
}

/** The type's name for a column of a result, by OID. */
export function postgresTypeName(oid: number): string {
  return BUILTIN[oid]?.name ?? `oid ${oid}`;
}

/** How a temporal type stores its time. */
export function postgresTemporalStorage(oid: number): TemporalStorage | null {
  if (oid === 1082) return "date";
  if (oid === 1114) return "local";
  if (oid === 1184) return "instant";
  return null;
}

const asText = (value: string): string => value;

/** The length of a `bytea` from PostgreSQL's `hex` output (`\x0a0b`), without decoding it. */
function bytes(value: string): { byteLength: number } {
  if (value.startsWith("\\x")) return { byteLength: Math.floor((value.length - 2) / 2) };
  return { byteLength: Buffer.byteLength(value) };
}

/**
 * A `real` (a 32-bit float) as the double that is exactly its value: its
 * text is the shortest that reads back as the 32-bit float, which as a
 * double is a different number, so a filter by the value shown would find
 * nothing.
 */
const float32 = (value: string): number => Math.fround(Number(value));

/**
 * What the text of a value of type `oid` is in a CSV, for the types most
 * files hold: whole numbers and `float8`, `numeric`, booleans, text, dates,
 * and timestamps. A `real` is left out: it is not written as it is sent.
 */
export function postgresCsv(oid: number): CsvKind | undefined {
  switch (oid) {
    case 21:
    case 23:
    case 701:
      return "number";
    case 20:
    case 1700:
      return "digits";
    case 16:
      return "boolean";
    case 25:
    case 1043:
    case 1082:
    case 1114:
    case 1184:
      return "text";
    default:
      return undefined;
  }
}

/**
 * The parser for a value of type `oid` in text format: booleans, small
 * integers, and floats become JavaScript values; `bytea` becomes its length;
 * everything else (`int8`, `numeric`, dates, times, arrays, JSON) stays
 * PostgreSQL's text, for `collect`.
 */
export function postgresTypeParser(oid: number): (value: string) => unknown {
  switch (oid) {
    case 16:
      return (value) => value === "t";
    case 21:
    case 23:
    case 26:
    case 701:
      return Number;
    case 700:
      return float32;
    case 17:
      return bytes;
    default:
      return asText;
  }
}
