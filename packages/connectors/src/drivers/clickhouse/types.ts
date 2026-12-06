import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/**
 * ClickHouse's types as Novi reads them. Types arrive as text
 * (`Nullable(DateTime64(3, 'UTC'))`); the wrappers that only change how a
 * value is stored or whether it may be missing (`Nullable`,
 * `LowCardinality`, `SimpleAggregateFunction`) are looked through.
 */

/** A type with its storage wrappers taken off: `LowCardinality(Nullable(String))` is `String`. */
export function innerType(type: string): { type: string; nullable: boolean } {
  let inner = type.trim();
  let nullable = false;
  for (;;) {
    const wrapper = /^(Nullable|LowCardinality)\((.*)\)$/s.exec(inner);
    if (wrapper !== null) {
      if (wrapper[1] === "Nullable") nullable = true;
      inner = (wrapper[2] as string).trim();
      continue;
    }
    // `SimpleAggregateFunction(sum, UInt64)` holds a value of its last argument's type.
    const aggregate = /^SimpleAggregateFunction\([^,]+,\s*(.*)\)$/s.exec(inner);
    if (aggregate !== null) {
      inner = (aggregate[1] as string).trim();
      continue;
    }
    return { type: inner, nullable };
  }
}

/** The name of a type without its arguments: `DateTime64(3, 'UTC')` is `DateTime64`. */
const familyOf = (type: string): string => /^[A-Za-z0-9_]+/.exec(type)?.[0] ?? type;

const BY_FAMILY: Record<string, BaseType> = {
  Bool: "boolean",
  UInt8: "integer",
  UInt16: "integer",
  UInt32: "integer",
  UInt64: "integer",
  UInt128: "integer",
  UInt256: "integer",
  Int8: "integer",
  Int16: "integer",
  Int32: "integer",
  Int64: "integer",
  Int128: "integer",
  Int256: "integer",
  Float32: "float",
  Float64: "float",
  BFloat16: "float",
  Decimal: "decimal",
  Decimal32: "decimal",
  Decimal64: "decimal",
  Decimal128: "decimal",
  Decimal256: "decimal",
  String: "string",
  FixedString: "string",
  UUID: "string",
  IPv4: "string",
  IPv6: "string",
  Enum8: "string",
  Enum16: "string",
  Date: "date",
  Date32: "date",
  DateTime: "datetime",
  DateTime64: "datetime",
  Time: "time",
  Time64: "time",
  JSON: "json",
  Object: "json",
  Array: "json",
  Map: "json",
  Tuple: "json",
  Nested: "json",
};

/** The base type of a ClickHouse type. */
export function clickhouseBaseType(type: string): BaseType {
  return BY_FAMILY[familyOf(innerType(type).type)] ?? "unknown";
}

/**
 * How a column stores times. `DateTime` and `DateTime64` hold an instant
 * (their zone only changes how it reads), `Date` and `Date32` a day.
 */
export function clickhouseTemporalStorage(type: string): TemporalStorage | null {
  const family = familyOf(innerType(type).type);
  if (family === "DateTime" || family === "DateTime64") return "instant";
  if (family === "Date" || family === "Date32") return "date";
  return null;
}

/**
 * Reads a value of a column of `type` from the JSON ClickHouse writes, as
 * `DriverValue` asks: whole numbers past 32 bits and decimals arrive as
 * text (the driver asks for them quoted), times as ISO 8601 text with `Z`,
 * and arrays, maps, tuples, and JSON objects as their JSON text. A
 * `FixedString` loses the zero bytes it is padded with.
 */
export function valueReader(type: string): (value: unknown) => DriverValue {
  const family = familyOf(innerType(type).type);
  if (family === "FixedString") {
    return (value) => (typeof value === "string" ? withoutPadding(value) : plain(value));
  }
  if (family === "Float32") {
    // As the double that is exactly the 32-bit float, not the shortest text of it read as a double.
    return (value) => (typeof value === "number" ? Math.fround(value) : plain(value));
  }
  return plain;
}

/** Text without the zero bytes a `FixedString` is padded with at its end. */
function withoutPadding(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 0) end--;
  return text.slice(0, end);
}

function plain(value: unknown): DriverValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  return JSON.stringify(value);
}
