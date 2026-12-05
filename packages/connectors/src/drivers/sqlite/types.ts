import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/**
 * The base type of a SQLite column from its declared type. Dates, times,
 * booleans, and JSON are recognised by name first, since SQLite stores them
 * as text or numbers; everything else follows SQLite's affinity rules
 * (https://www.sqlite.org/datatype3.html#determination_of_column_affinity).
 * Declared `DATE`, `DATETIME`, and `TIMESTAMP` columns store ISO text.
 */
export function sqliteColumnType(declared: string | null | undefined): {
  baseType: BaseType;
  temporalStorage: TemporalStorage | null;
} {
  const type = (declared ?? "").trim().toUpperCase();
  if (type === "") return { baseType: "unknown", temporalStorage: null };
  if (/^BOOL(EAN)?\b/.test(type)) return { baseType: "boolean", temporalStorage: null };
  if (/^(DATETIME|TIMESTAMP)\b/.test(type))
    return { baseType: "datetime", temporalStorage: "iso-text" };
  if (/^DATE\b/.test(type)) return { baseType: "date", temporalStorage: "iso-text" };
  if (/^TIME\b/.test(type)) return { baseType: "time", temporalStorage: null };
  if (/^JSONB?\b/.test(type)) return { baseType: "json", temporalStorage: null };
  if (type.includes("INT")) return { baseType: "integer", temporalStorage: null };
  if (/CHAR|CLOB|TEXT/.test(type)) return { baseType: "string", temporalStorage: null };
  if (type.includes("BLOB")) return { baseType: "binary", temporalStorage: null };
  if (/REAL|FLOA|DOUB/.test(type)) return { baseType: "float", temporalStorage: null };
  return { baseType: "decimal", temporalStorage: null };
}

/**
 * The base type of an expression column, which SQLite gives no type, from
 * the values in the first rows: integers, numbers, text, or bytes when all
 * agree; `unknown` when they are mixed or all missing.
 */
export function inferredType(values: readonly DriverValue[]): BaseType {
  let type: BaseType | null = null;
  for (const value of values) {
    if (value === null) continue;
    let own: BaseType;
    if (typeof value === "bigint") own = "integer";
    else if (typeof value === "number") own = Number.isInteger(value) ? "integer" : "float";
    else if (typeof value === "string") own = "string";
    else if (typeof value === "object" && "byteLength" in value) own = "binary";
    else own = "unknown";
    if (type === null) type = own;
    else if (type !== own) {
      if ((type === "integer" && own === "float") || (type === "float" && own === "integer")) {
        type = "float";
      } else {
        return "unknown";
      }
    }
  }
  return type ?? "unknown";
}
