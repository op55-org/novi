import type { BaseType, TemporalStorage } from "@novi/core";

/**
 * The base type of a DuckDB type, from its name as DuckDB writes it
 * (`DECIMAL(10,2)`, `TIMESTAMP WITH TIME ZONE`, `INTEGER[]`).
 *
 * Apart from what reads DuckDB's values, so that the server, which only
 * names types, does not load DuckDB with it.
 */
export function duckdbColumnType(name: string): {
  baseType: BaseType;
  temporalStorage: TemporalStorage | null;
} {
  const type = name.trim().toUpperCase();
  const plain = (baseType: BaseType) => ({ baseType, temporalStorage: null });
  // Lists, arrays, structs, maps, and unions travel as JSON text.
  if (/\[\d*\]$/.test(type) || /^(STRUCT|MAP|UNION|VARIANT)\b/.test(type)) return plain("json");
  if (/^ENUM\b/.test(type)) return plain("string");
  if (/^DECIMAL\b|^NUMERIC\b/.test(type)) return plain("decimal");
  if (/^TIMESTAMP(_NS)? WITH TIME ZONE$|^TIMESTAMPTZ$|^TIMESTAMP_TZ/.test(type)) {
    return { baseType: "datetime", temporalStorage: "instant" };
  }
  if (/^(TIMESTAMP|DATETIME)/.test(type)) return { baseType: "datetime", temporalStorage: "local" };
  if (type === "DATE") return { baseType: "date", temporalStorage: "date" };
  if (/^TIME/.test(type)) return plain("time");
  switch (type) {
    case "BOOLEAN":
      return plain("boolean");
    case "TINYINT":
    case "SMALLINT":
    case "INTEGER":
    case "BIGINT":
    case "HUGEINT":
    case "UTINYINT":
    case "USMALLINT":
    case "UINTEGER":
    case "UBIGINT":
    case "UHUGEINT":
    case "BIGNUM":
    case "VARINT":
      return plain("integer");
    case "FLOAT":
    case "DOUBLE":
      return plain("float");
    case "VARCHAR":
    case "UUID":
      return plain("string");
    case "JSON":
      return plain("json");
    case "BLOB":
      return plain("binary");
    default:
      return plain("unknown");
  }
}
