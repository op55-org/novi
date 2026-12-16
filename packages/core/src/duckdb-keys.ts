import type { KeyTypes } from "./metadata.ts";

/** Exact comparison groups for DuckDB queries and working copies. */
export const DUCKDB_KEY_TYPES: KeyTypes = [
  { baseType: "float", pattern: "DOUBLE", group: "double" },
  {
    baseType: "integer",
    pattern: "U?(?:TINYINT|SMALLINT|INTEGER|BIGINT)|HUGEINT",
    group: "whole",
  },
  { baseType: "integer", pattern: "UHUGEINT", group: "unsigned128" },
  { baseType: "decimal", pattern: "DECIMAL\\(\\d+,\\s*\\d+\\)", group: "same", identical: true },
  { baseType: "string", pattern: "VARCHAR", group: "text", text: true, losesKeyOnGrouping: true },
  { baseType: "string", pattern: "UUID", group: "uuid" },
  { baseType: "binary", pattern: "BLOB", group: "bytes" },
  { baseType: "time", pattern: "TIME", group: "time" },
  { baseType: "datetime", pattern: "TIMESTAMPTZ|TIMESTAMP WITH TIME ZONE", group: "instant" },
  {
    baseType: "datetime",
    pattern: "TIMESTAMP(?:_NS|_MS|_S)?",
    group: "same",
    identical: true,
  },
  { baseType: "date", pattern: "DATE", group: "day" },
  { baseType: "boolean", pattern: "BOOLEAN", group: "flag" },
];
