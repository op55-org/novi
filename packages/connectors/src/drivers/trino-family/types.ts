import type { BaseType, TemporalStorage } from "@novi/core";

/**
 * The types of Trino's SQL as Novi reads them, by Trino's names
 * (`varchar(20)`, `timestamp(6) with time zone`, `row(a bigint)`) and by
 * Hive's, which AWS Glue lists a table's columns with (`string`, `int`,
 * `struct<a:bigint>`, `timestamptz`).
 */
const BY_NAME: Readonly<Record<string, BaseType>> = {
  boolean: "boolean",
  tinyint: "integer",
  smallint: "integer",
  integer: "integer",
  int: "integer",
  bigint: "integer",
  long: "integer",
  real: "float",
  float: "float",
  double: "float",
  decimal: "decimal",
  // A decimal of any size, which Trino's newer versions have.
  number: "decimal",
  varchar: "string",
  char: "string",
  string: "string",
  uuid: "string",
  ipaddress: "string",
  // Written as text: `2 03:04:05.321`, `3-2`.
  interval: "string",
  varbinary: "binary",
  binary: "binary",
  fixed: "binary",
  date: "date",
  time: "time",
  timestamp: "datetime",
  timestamptz: "datetime",
  json: "json",
  array: "json",
  list: "json",
  map: "json",
  row: "json",
  struct: "json",
};

const TIME_WITH_ZONE = /^time(?:\(\d+\))? with time zone$/i;

/** The base type of a type's name. A time of day with an offset is text: no base type holds one. */
export function trinoBaseType(type: string): BaseType {
  if (TIME_WITH_ZONE.test(type.trim())) return "string";
  const name = /^[a-z0-9]+/i.exec(type.trim())?.[0].toLowerCase() ?? "";
  return Object.hasOwn(BY_NAME, name) ? (BY_NAME[name] as BaseType) : "unknown";
}

/** Whether a type of time is an instant, a `timestamp with time zone`, rather than a wall-clock reading. */
export const isZoned = (type: string): boolean => /timestamptz|with time zone$/i.test(type.trim());

/** How a column of `type` stores its times; null for one that holds none. */
export function trinoTemporalStorage(type: string): TemporalStorage | null {
  switch (trinoBaseType(type)) {
    case "datetime":
      return isZoned(type) ? "instant" : "local";
    case "date":
      return "date";
    default:
      return null;
  }
}
