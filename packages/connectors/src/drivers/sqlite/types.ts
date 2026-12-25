import type { BaseType, TemporalStorage } from "@novi/core";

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

const INTEGER_NAME = /\b(?:U|TINY|SMALL|MEDIUM|BIG|LONG|HUGE)?INT(?:EGER)?\d*\b/i;
const NUMBER_NAME = /\b(?:NUMERIC|NUMBER|DECIMAL|DEC|MONEY)\b/i;

/**
 * Whether a declared type says what kind of values its column holds. SQLite
 * gives a number's affinity to every name it does not know (`UUID`,
 * `STRING`) and to any with INT in it (`POINT`), and stores text there as
 * it is. Only a name that is a number's own promises numbers.
 */
export function declaresKind(declared: string): boolean {
  const { baseType } = sqliteColumnType(declared);
  if (baseType === "unknown") return false;
  if (baseType === "integer") return INTEGER_NAME.test(declared);
  if (baseType === "decimal") return NUMBER_NAME.test(declared);
  return true;
}

/**
 * Whether a table's column has a declared type that says nothing of its
 * values, which SQLite takes for a number's. One with no declared type at
 * all is of an unknown type, and shows whatever it holds.
 */
export const saysNothing = (declared: string): boolean =>
  sqliteColumnType(declared).baseType !== "unknown" && !declaresKind(declared);

/** The type of a column found to hold text, or nothing but binary values. Numbers keep the declared one. */
export function heldType(held: string | undefined): ReturnType<typeof sqliteColumnType> | null {
  if (held === "text") return { baseType: "string", temporalStorage: null };
  if (held === "binary") return { baseType: "binary", temporalStorage: null };
  return null;
}
