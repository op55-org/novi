import {
  type DuckDBDataChunk,
  DuckDBDateValue,
  type DuckDBType,
  DuckDBTypeId,
  type DuckDBValue,
  JsonDuckDBValueConverter,
} from "@duckdb/node-api";
import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/**
 * The base type of a DuckDB type, from its name as DuckDB writes it
 * (`DECIMAL(10,2)`, `TIMESTAMP WITH TIME ZONE`, `INTEGER[]`).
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

/** A DuckDB date's day number for infinity; DuckDB writes it as a far-off year. */
const INFINITE_DAYS = 2_147_483_647;

/**
 * The rows of a chunk as driver values, by each column's type. Times and
 * large numbers stay as DuckDB's text or as `bigint`, for `collect`.
 */
export function chunkRows(chunk: DuckDBDataChunk, types: readonly DuckDBType[]): DriverValue[][] {
  const rows = chunk.getRows();
  const nested = types.some((type) => isNested(type.typeId));
  const json = nested ? chunk.convertRows(JsonDuckDBValueConverter) : null;
  return rows.map((row, r) =>
    row.map((value, c) => {
      const type = types[c];
      if (value === null || type === undefined) return null;
      if (isNested(type.typeId)) return JSON.stringify(json?.[r]?.[c] ?? null);
      return driverValue(value, type.typeId);
    }),
  );
}

function isNested(typeId: DuckDBTypeId): boolean {
  return (
    typeId === DuckDBTypeId.LIST ||
    typeId === DuckDBTypeId.ARRAY ||
    typeId === DuckDBTypeId.STRUCT ||
    typeId === DuckDBTypeId.MAP ||
    typeId === DuckDBTypeId.UNION ||
    typeId === DuckDBTypeId.VARIANT
  );
}

function driverValue(value: DuckDBValue, typeId: DuckDBTypeId): DriverValue {
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string") return value;
  if (value instanceof DuckDBDateValue) {
    if (value.days === INFINITE_DAYS) return "infinity";
    if (value.days === -INFINITE_DAYS) return "-infinity";
    return value.toString();
  }
  if (
    typeId === DuckDBTypeId.BLOB &&
    typeof value === "object" &&
    value !== null &&
    "bytes" in value
  ) {
    const bytes = (value as { bytes: unknown }).bytes;
    if (bytes instanceof Uint8Array) return bytes;
  }
  // Decimals, timestamps, times, intervals, UUIDs, bits: DuckDB's own text.
  return String(value);
}
