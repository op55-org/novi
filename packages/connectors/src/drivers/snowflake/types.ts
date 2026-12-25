import type { BaseType, TemporalStorage } from "@novi/core";
import type { DriverValue } from "../../types.ts";

/**
 * Snowflake's types: how a column of a result or of the catalog is named,
 * and how the SQL API writes its values ("Handling responses",
 * docs.snowflake.com/en/developer-guide/sql-api/handling-responses). The API
 * writes every value as text, whatever its type.
 */

/** A column as the SQL API describes it (`resultSetMetaData.rowType`). */
export interface ApiColumn {
  name: string;
  /** The API's own name of the type: `fixed`, `text`, `timestamp_ltz`, … in either case. */
  type: string;
  length: number | null;
  precision: number | null;
  scale: number | null;
}

/** A column as the catalog describes it (`INFORMATION_SCHEMA.COLUMNS`). */
export interface CatalogType {
  dataType: string;
  characters: string | null;
  precision: string | null;
  scale: string | null;
  fraction: string | null;
}

/** Types whose name says all there is to say. */
const PLAIN: Readonly<Record<string, string>> = {
  REAL: "FLOAT",
  FLOAT: "FLOAT",
  DOUBLE: "FLOAT",
  BOOLEAN: "BOOLEAN",
  DATE: "DATE",
};
/** Types whose name carries the digits kept of a second. */
const CLOCKS = new Set(["TIME", "TIMESTAMP_NTZ", "TIMESTAMP_LTZ", "TIMESTAMP_TZ"]);

const sized = (name: string, size: number | string | null): string =>
  size === null || Number(size) <= 0 ? name : `${name}(${size})`;

/**
 * The type as SQL writes it, which people read and the dialect tells a
 * column's storage by: `NUMBER(12,2)`, `VARCHAR(16)`, `TIMESTAMP_NTZ(9)`. It
 * says nothing of a collation: a result's description has a place for one,
 * but the catalog does not say which columns have one, so the dialect reads
 * every text column without.
 */
function typeName(
  type: string,
  about: {
    characters: number | string | null;
    precision: number | string | null;
    scale: number | string | null;
    fraction: number | string | null;
  },
): string {
  const name = type.toUpperCase();
  if (name === "FIXED" || name === "NUMBER") {
    // A number nothing more is known of: the widest, whose places the type does not say.
    if (about.precision === null) return "NUMBER";
    return `NUMBER(${about.precision},${about.scale ?? 0})`;
  }
  if (name === "TEXT" || name === "VARCHAR") return sized("VARCHAR", about.characters);
  if (name === "BINARY") return sized("BINARY", about.characters);
  if (name === "DECFLOAT") return "DECFLOAT(38)";
  if (CLOCKS.has(name)) return `${name}(${about.fraction ?? 9})`;
  return PLAIN[name] ?? name;
}

/** The type of a result's column. */
export const resultTypeName = (column: ApiColumn): string =>
  typeName(column.type, {
    characters: column.length,
    precision: column.precision,
    scale: column.scale,
    fraction: column.scale,
  });

/** The type of a table's column. */
export const catalogTypeName = (column: CatalogType): string => typeName(column.dataType, column);

/** Types whose values are JSON as text, or text shaped like it. */
const NESTED = new Set([
  "VARIANT",
  "OBJECT",
  "ARRAY",
  "MAP",
  "VECTOR",
  "GEOGRAPHY",
  "GEOMETRY",
  "FILE",
]);

/** The base type of a type as `typeName` writes it. */
export function snowflakeBaseType(databaseType: string): BaseType {
  const name = /^[A-Z_]+/.exec(databaseType)?.[0] ?? "";
  switch (name) {
    case "NUMBER":
      return /^NUMBER\(\d+,0\)$/.test(databaseType) ? "integer" : "decimal";
    case "DECFLOAT":
      return "decimal";
    case "FLOAT":
      return "float";
    case "VARCHAR":
    case "UUID":
    case "IPADDRESS":
      return "string";
    case "BOOLEAN":
      return "boolean";
    case "DATE":
      return "date";
    case "TIME":
      return "time";
    case "TIMESTAMP_NTZ":
    case "TIMESTAMP_LTZ":
    case "TIMESTAMP_TZ":
      return "datetime";
    case "BINARY":
      return "binary";
    default:
      return NESTED.has(name) ? "json" : "unknown";
  }
}

/** How a column of the type stores its times; null for types that hold none. */
export function snowflakeTemporalStorage(databaseType: string): TemporalStorage | null {
  if (databaseType.startsWith("TIMESTAMP_NTZ")) return "local";
  if (databaseType.startsWith("TIMESTAMP_")) return "instant";
  if (databaseType === "DATE") return "date";
  return null;
}

/** A value the API wrote in a shape its documentation does not give the type. */
export class UnreadableValue extends Error {
  constructor(databaseType: string) {
    // The type only: the value is a person's data, and errors are logged.
    super(`Snowflake wrote a ${databaseType} in a form Novi does not read.`);
  }
}

/**
 * How every statement asks for the times in its result, as parameters of
 * the API ("Formatting the output of query results",
 * docs.snowflake.com/en/developer-guide/sql-api/handling-responses): each
 * written out, to the nanosecond, an instant with its offset, and a year
 * before the common era with a sign (`UUUU`). The page describes what the
 * API writes when nothing is asked in two ways, as seconds with a fraction
 * and as nanoseconds, which near 1970 look alike; so nothing but these forms
 * is read.
 */
export const TIME_FORMATS = {
  date_output_format: "UUUU-MM-DD",
  time_output_format: "HH24:MI:SS.FF9",
  timestamp_ntz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9",
  timestamp_ltz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
  timestamp_tz_output_format: "UUUU-MM-DD HH24:MI:SS.FF9 TZH:TZM",
} as const;

const two = (value: number) => String(value).padStart(2, "0");
/** A fraction of a second, written in nine digits, after its point and without the zeros that end it. */
const fractionText = (nanoseconds: string): string => {
  const digits = nanoseconds.replace(/0+$/, "");
  return digits === "" ? "" : `.${digits}`;
};
/** A year as ISO 8601 writes one outside 0000 to 9999: with its sign and six digits. */
const yearText = (year: number): string =>
  year >= 0 && year <= 9999
    ? String(year).padStart(4, "0")
    : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;

type Reader = (text: string) => DriverValue | undefined;

/** A day, by the milliseconds from the epoch to its start on UTC, and as Novi writes one. */
function dayOf(text: string): { start: number; text: string } | undefined {
  const match = /^(-?\d{4,6})-(\d{2})-(\d{2})$/.exec(text);
  if (match === null) return undefined;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  const date = new Date(0);
  const start = date.setUTCFullYear(year, month - 1, day);
  // A day its month does not have is none.
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return { start, text: `${yearText(year)}-${two(month)}-${two(day)}` };
}

/** A time of day, by the milliseconds after midnight, cut, and as Novi writes one. */
function clockOf(text: string): { milliseconds: number; text: string } | undefined {
  const match = /^((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)\.(\d{9})$/.exec(text);
  if (match === null) return undefined;
  const [, clock = "", nanoseconds = ""] = match;
  const [hours, minutes, seconds] = clock.split(":").map(Number) as [number, number, number];
  return {
    milliseconds:
      ((hours * 60 + minutes) * 60 + seconds) * 1000 + Number(nanoseconds.slice(0, 3)),
    text: `${clock}${fractionText(nanoseconds)}`,
  };
}

const readDate: Reader = (text) => dayOf(text)?.text;
const readTime: Reader = (text) => clockOf(text)?.text;

/** A wall-clock time: a day and a time of day, with no offset. */
const readLocal: Reader = (text) => {
  const [day = "", clock = "", ...more] = text.split(" ");
  const on = dayOf(day);
  const at = clockOf(clock);
  if (on === undefined || at === undefined || more.length > 0) return undefined;
  return `${on.text} ${at.text}`;
};

/** An instant, cut to the millisecond before it: a reading, and the offset it was read at. */
const readInstant: Reader = (text) => {
  const match = /^(\S+) (\S+) ([+-])(\d{2}):(\d{2})$/.exec(text);
  const on = dayOf(match?.[1] ?? "");
  const at = clockOf(match?.[2] ?? "");
  if (match === null || on === undefined || at === undefined) return undefined;
  const offset = (Number(match[4]) * 60 + Number(match[5])) * 60_000;
  return on.start + at.milliseconds - (match[3] === "-" ? -offset : offset);
};

const INFINITE: Readonly<Record<string, number>> = {
  inf: Number.POSITIVE_INFINITY,
  infinity: Number.POSITIVE_INFINITY,
  "-inf": Number.NEGATIVE_INFINITY,
  "-infinity": Number.NEGATIVE_INFINITY,
  nan: Number.NaN,
};

const readFloat: Reader = (text) => {
  const value = INFINITE[text.toLowerCase()];
  if (value !== undefined) return value;
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text) ? Number(text) : undefined;
};

const readBoolean: Reader = (text) => {
  const value = text.toLowerCase();
  return value === "true" || value === "1"
    ? true
    : value === "false" || value === "0"
      ? false
      : undefined;
};

/** Binary is written as two hexadecimal digits a byte; only its length is kept. */
const readBinary: Reader = (text) =>
  text.length % 2 === 0 ? { byteLength: text.length / 2 } : undefined;

const asWritten: Reader = (text) => text;

function readerFor(databaseType: string): Reader {
  switch (snowflakeBaseType(databaseType)) {
    case "float":
      return readFloat;
    case "boolean":
      return readBoolean;
    case "date":
      return readDate;
    case "time":
      return readTime;
    case "datetime":
      return databaseType.startsWith("TIMESTAMP_NTZ") ? readLocal : readInstant;
    case "binary":
      return readBinary;
    default:
      return asWritten;
  }
}

/**
 * What a value of the type becomes in a row handed over (`DriverValue`).
 * Whole numbers and decimals stay the text the API wrote; JSON stays its
 * text. Throws `UnreadableValue` for text the type cannot be.
 */
export function valueReader(databaseType: string): (value: unknown) => DriverValue {
  const read = readerFor(databaseType);
  return (value) => {
    if (value === null) return null;
    const found = typeof value === "string" ? read(value) : undefined;
    if (found === undefined) throw new UnreadableValue(databaseType);
    return found;
  };
}
