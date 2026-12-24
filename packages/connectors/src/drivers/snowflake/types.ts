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
  collation: string | null;
}

/** A column as the catalog describes it (`INFORMATION_SCHEMA.COLUMNS`). */
export interface CatalogType {
  dataType: string;
  characters: string | null;
  precision: string | null;
  scale: string | null;
  fraction: string | null;
  collation: string | null;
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

const collated = (collation: string | null): string =>
  collation === null || collation === "" ? "" : ` COLLATE '${collation}'`;
const sized = (name: string, size: number | string | null): string =>
  size === null || Number(size) <= 0 ? name : `${name}(${size})`;

/**
 * The type as SQL writes it, which people read and the dialect tells a
 * column's storage by: `NUMBER(12, 2)`, `VARCHAR(16) COLLATE 'en-ci'`,
 * `TIMESTAMP_NTZ(9)`.
 */
function typeName(
  type: string,
  about: {
    characters: number | string | null;
    precision: number | string | null;
    scale: number | string | null;
    fraction: number | string | null;
    collation: string | null;
  },
): string {
  const name = type.toUpperCase();
  if (name === "FIXED" || name === "NUMBER") {
    // A number nothing more is known of: the widest, whose places the type does not say.
    if (about.precision === null) return "NUMBER";
    return `NUMBER(${about.precision},${about.scale ?? 0})`;
  }
  if (name === "TEXT" || name === "VARCHAR") {
    return `${sized("VARCHAR", about.characters)}${collated(about.collation)}`;
  }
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
    collation: column.collation,
  });

/** The type of a table's column. */
export const catalogTypeName = (column: CatalogType): string =>
  typeName(column.dataType, column);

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

/** A moment as whole seconds and the nanoseconds after them. */
interface Moment {
  seconds: number;
  /** From 0 to 999,999,999, whatever the sign of `seconds`. */
  nanoseconds: number;
}

const NANOSECONDS = 1_000_000_000;
/** Seconds of any year from 0 to 9999 have at most 12 digits; more digits without a point count nanoseconds. */
const MOST_SECONDS_DIGITS = 12;

/**
 * Seconds since the epoch as the API writes them, with their fraction
 * (`1616173619.000000000`). One passage of the documentation says a
 * timestamp is written in nanoseconds instead, where every example has a
 * point: text without one and too long to be seconds is read as those.
 */
function moment(text: string): Moment | undefined {
  const match = /^(-?)(\d+)(?:\.(\d{0,9})\d*)?$/.exec(text);
  if (match === null) return undefined;
  const [, sign, digits = "", fraction] = match;
  let seconds: number;
  let nanoseconds: number;
  if (fraction === undefined && digits.length > MOST_SECONDS_DIGITS) {
    seconds = Number(digits.slice(0, -9));
    nanoseconds = Number(digits.slice(-9));
  } else {
    seconds = Number(digits);
    nanoseconds = Number((fraction ?? "").padEnd(9, "0"));
  }
  if (sign === "-") {
    // Counted down to the second before, so the fraction always adds.
    return nanoseconds === 0
      ? { seconds: 0 - seconds, nanoseconds }
      : { seconds: -seconds - 1, nanoseconds: NANOSECONDS - nanoseconds };
  }
  return { seconds, nanoseconds };
}

const two = (value: number) => String(value).padStart(2, "0");
/** A fraction of a second as text after its point, without the zeros that end it. */
const fractionText = (nanoseconds: number): string =>
  nanoseconds === 0 ? "" : `.${String(nanoseconds).padStart(9, "0").replace(/0+$/, "")}`;
/** A year as ISO 8601 writes one outside 0000 to 9999: with its sign and six digits. */
const yearText = (year: number): string =>
  year >= 0 && year <= 9999
    ? String(year).padStart(4, "0")
    : `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;

const dayText = (date: Date): string =>
  `${yearText(date.getUTCFullYear())}-${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())}`;
const clockText = (date: Date): string =>
  `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())}`;

type Reader = (text: string) => DriverValue | undefined;

/** Days since the epoch as a date. */
const readDate: Reader = (text) => {
  if (!/^-?\d{1,9}$/.test(text)) return undefined;
  const date = new Date(Number(text) * 86_400_000);
  return Number.isNaN(date.getTime()) ? undefined : dayText(date);
};

/** Seconds since midnight as a time of day. */
const readTime: Reader = (text) => {
  const at = moment(text);
  if (at === undefined || at.seconds < 0 || at.seconds > 86_400) return undefined;
  const hours = Math.floor(at.seconds / 3600);
  const minutes = Math.floor(at.seconds / 60) % 60;
  return `${two(hours)}:${two(minutes)}:${two(at.seconds % 60)}${fractionText(at.nanoseconds)}`;
};

/** A wall-clock time, written as the seconds from the epoch to it as if it were UTC. */
const readLocal: Reader = (text) => {
  const at = moment(text);
  if (at === undefined) return undefined;
  const date = new Date(at.seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return `${dayText(date)} ${clockText(date)}${fractionText(at.nanoseconds)}`;
};

/** An instant, cut to the millisecond before it. */
const readInstant: Reader = (text) => {
  const at = moment(text);
  return at === undefined ? undefined : at.seconds * 1000 + Math.floor(at.nanoseconds / 1_000_000);
};

/** An instant with the offset it was stored with after it (minutes, plus 1440), which does not move it. */
const readZoned: Reader = (text) => {
  const match = /^(\S+) (\d{1,4})$/.exec(text);
  return match === null ? undefined : readInstant(match[1] ?? "");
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
      if (databaseType.startsWith("TIMESTAMP_NTZ")) return readLocal;
      return databaseType.startsWith("TIMESTAMP_TZ") ? readZoned : readInstant;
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
