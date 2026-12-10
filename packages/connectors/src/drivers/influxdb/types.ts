import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/**
 * InfluxDB 3's types as Novi reads them. They arrive as Apache Arrow's
 * names, as DataFusion writes them (`Timestamp(ns)`, `Dictionary(Int32,
 * Utf8)`, `Decimal128(38, 10)`). A tag is a dictionary of text; a table's
 * `time` is a timestamp in nanoseconds without a zone, which InfluxDB reads
 * on UTC, so it is an instant.
 */

/** The name of a type without its arguments: `Timestamp(ns, "UTC")` is `Timestamp`. */
const familyOf = (type: string): string => /^[A-Za-z0-9]+/.exec(type.trim())?.[0] ?? type;

/** The type a dictionary holds: `Dictionary(Int32, Utf8)` holds `Utf8`. */
const dictionaryValue = (type: string): string | undefined =>
  /^Dictionary\(\s*[A-Za-z0-9]+\s*,\s*(.*)\)$/s.exec(type.trim())?.[1];

const BY_FAMILY: Record<string, BaseType> = {
  Boolean: "boolean",
  Int8: "integer",
  Int16: "integer",
  Int32: "integer",
  Int64: "integer",
  UInt8: "integer",
  UInt16: "integer",
  UInt32: "integer",
  UInt64: "integer",
  Float16: "float",
  Float32: "float",
  Float64: "float",
  Decimal32: "decimal",
  Decimal64: "decimal",
  Decimal128: "decimal",
  Decimal256: "decimal",
  Utf8: "string",
  LargeUtf8: "string",
  Utf8View: "string",
  Date32: "date",
  Date64: "date",
  Timestamp: "datetime",
  Time32: "time",
  Time64: "time",
  // Written as text: `1 days 2 hours`, `PT90S`.
  Interval: "string",
  Duration: "string",
  Binary: "binary",
  LargeBinary: "binary",
  BinaryView: "binary",
  FixedSizeBinary: "binary",
  List: "json",
  LargeList: "json",
  ListView: "json",
  FixedSizeList: "json",
  Struct: "json",
  Map: "json",
};

/** The base type of an InfluxDB type; a dictionary has the base type of what it holds. */
export function influxdbBaseType(type: string): BaseType {
  const held = dictionaryValue(type);
  if (held !== undefined) return influxdbBaseType(held);
  return BY_FAMILY[familyOf(type)] ?? "unknown";
}

/** How a column stores times: a timestamp is an instant (InfluxDB reads one without a zone on UTC), a date a day. */
export function influxdbTemporalStorage(type: string): TemporalStorage | null {
  switch (familyOf(type)) {
    case "Timestamp":
      return "instant";
    case "Date32":
    case "Date64":
      return "date";
    default:
      return null;
  }
}

/** Whether a column of `type` is a tag: a dictionary of text, which is how InfluxDB 3 holds tags. */
export function isTag(type: string): boolean {
  const held = dictionaryValue(type);
  return held !== undefined && influxdbBaseType(held) === "string";
}

/**
 * A number as JSON wrote it, kept as its text (`JSON.rawJSON`), so a
 * 64-bit whole number or a decimal is never rounded through a double. Rows
 * are parsed with `exactNumbers`, which leaves one of these for each number.
 */
interface RawNumber {
  readonly rawJSON: string;
}

const isRaw = (value: unknown): value is RawNumber =>
  typeof value === "object" && value !== null && JSON_RAW.isRawJSON(value);

/** `JSON.rawJSON` and `JSON.isRawJSON`, which Node has and TypeScript's library does not yet declare. */
const JSON_RAW = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  isRawJSON(value: unknown): boolean;
};

/**
 * A whole number's digits as a JSON number, written as they are where the
 * value is sent (`JSON.stringify` keeps raw JSON). Throws on anything but
 * an optional sign and digits.
 */
export function rawNumber(digits: string): unknown {
  if (!/^-?\d+$/.test(digits)) throw new TypeError("Only whole numbers are sent as their digits.");
  return JSON_RAW.rawJSON(digits);
}

/** Parses a line of JSON with each number kept as the text it was written as. */
export function exactNumbers(line: string): unknown {
  return JSON.parse(line, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined
      ? JSON_RAW.rawJSON(context.source)
      : value,
  );
}

/** A value as plain JSON writes it, with numbers as their text. */
const plain = (value: unknown): DriverValue => {
  if (value === null || value === undefined) return null;
  if (isRaw(value)) return value.rawJSON;
  if (typeof value === "string" || typeof value === "boolean") return value;
  return JSON.stringify(value);
};

/**
 * Reads a value of a column of `type` from a row of InfluxDB's JSON lines
 * (parsed with `exactNumbers`), as `DriverValue` asks: whole numbers and
 * decimals as their text, doubles as numbers (InfluxDB writes a value that
 * is not finite as missing), a timestamp without a zone as an instant on
 * UTC (`Z` added), one with a zone as written, binary values as their
 * length, and lists and structures as their JSON text.
 */
export function valueReader(type: string): (value: unknown) => DriverValue {
  const held = dictionaryValue(type);
  if (held !== undefined) return valueReader(held);
  const family = familyOf(type);
  switch (BY_FAMILY[family]) {
    case "float":
      if (family === "Float64") return (value) => (isRaw(value) ? Number(value.rawJSON) : null);
      // As the double that is exactly the narrower float, not the shortest text of it read as a double.
      return (value) => (isRaw(value) ? Math.fround(Number(value.rawJSON)) : null);
    case "datetime":
      // `Timestamp(ns)` and `Timestamp(Nanosecond, None)` have no zone;
      // `Timestamp(ns, "UTC")` is written with its offset.
      if (/^Timestamp\(\s*[A-Za-z]+\s*(,\s*None\s*)?\)$/.test(type.trim())) {
        return (value) => (typeof value === "string" ? `${value}Z` : plain(value));
      }
      return plain;
    case "date":
      // A `Date64` is written as a time of day at midnight.
      return (value) => (typeof value === "string" ? value.slice(0, 10) : plain(value));
    case "binary":
      // Written as hexadecimal; only its length is handed over.
      return (value) => (typeof value === "string" ? { byteLength: value.length / 2 } : null);
    case "json":
      return (value) => (value === null || value === undefined ? null : JSON.stringify(value));
    default:
      return plain;
  }
}

/** A column of a plan's schema: its name and its Arrow type. */
export interface PlanColumn {
  name: string;
  type: string;
}

/**
 * The columns of a plan's first operator, as `EXPLAIN VERBOSE` writes
 * them in its `physical_plan_with_schema` (`…, schema=[time:Timestamp(
 * Nanosecond, None), mean:Float64;N]`). Names are written as they are, so
 * the list is read finely: a name ends at the first `:` followed by an
 * Arrow type and then `, ` or the list's end. A name that itself holds
 * such a run (`"x:Int64, y"`) is read as two columns; the driver refuses
 * a row whose names are not the columns read here. Undefined when the
 * line holds no such list.
 */
export function planSchema(plan: string): PlanColumn[] | undefined {
  const line = (plan.split("\n", 1)[0] ?? "").trimEnd();
  const end = line.length - 1;
  if (line[end] !== "]") return undefined;
  const marker = "schema=[";
  for (let at = line.indexOf(marker); at !== -1; at = line.indexOf(marker, at + 1)) {
    const columns = columnsFrom(line, at + marker.length, end);
    if (columns !== undefined) return columns;
  }
  return undefined;
}

/** The columns written from `from` to the list's closing `]` at `end`, each name ending as early as it can. */
function columnsFrom(line: string, from: number, end: number): PlanColumn[] | undefined {
  if (from === end) return [];
  const columns: PlanColumn[] = [];
  let start = from;
  for (let colon = line.indexOf(":", from); colon !== -1; colon = line.indexOf(":", colon + 1)) {
    const after = typeEnd(line, colon + 1);
    if (after === -1) continue;
    const next = line.startsWith(";N", after) ? after + 2 : after;
    if (next !== end && !line.startsWith(", ", next)) continue;
    if (colon === start) return undefined;
    columns.push({ name: line.slice(start, colon), type: line.slice(colon + 1, after) });
    if (next === end) return columns;
    start = next + 2;
    // The next search starts after the `, `.
    colon = next + 1;
  }
  return undefined;
}

/**
 * The index after an Arrow type written at `from` (`Float64`,
 * `Dictionary(Int32, Utf8)`, `Timestamp(Nanosecond, Some("UTC"))`), or -1.
 */
function typeEnd(text: string, from: number): number {
  const name = /[A-Z][A-Za-z0-9]*/y;
  name.lastIndex = from;
  if (name.exec(text) === null) return -1;
  let at = name.lastIndex;
  if (text[at] !== "(") return at;
  let depth = 0;
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (char === '"') {
      const close = text.indexOf('"', at + 1);
      if (close === -1) return -1;
      at = close;
    } else if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
  }
  return -1;
}
