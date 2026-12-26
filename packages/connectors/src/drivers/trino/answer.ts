import { errorField } from "../../errors.ts";
import { isRawNumber } from "../../exact-json.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import type { DriverValue } from "../../types.ts";
import { clockTime, instant, toNanoseconds } from "../trino-family/times.ts";
import { isZoned, trinoBaseType } from "../trino-family/types.ts";

/**
 * What Trino's protocol says in its pages: columns, values as JSON, and
 * errors. A row is parsed with its numbers kept as text (`exactNumbers`).
 */

/** A column of a result: its type as text, and the same type taken apart, where rows name their fields. */
export interface TrinoColumn {
  name: string;
  type: string;
  signature: unknown;
}

/** An answer Trino, or what stands before it, refused a request with. */
export class TrinoRefusal extends Error {
  readonly status: number;
  /** The bytes of the whole body, where the message is only its head. */
  readonly bytes: number | undefined;
  /** Seconds it asks to wait before the next request; null where it does not say. */
  readonly wait: number | null;
  constructor(status: number, message: string, bytes: number | undefined, wait: number | null) {
    super(message);
    this.status = status;
    this.bytes = bytes;
    this.wait = wait;
  }
}

/** A statement Trino failed, as the last of its pages says. */
export class TrinoFailure extends Error {
  /** The error's name, which Trino's versions keep: `TABLE_NOT_FOUND`. */
  readonly errorName: string;
  /** `USER_ERROR`, `INTERNAL_ERROR`, `INSUFFICIENT_RESOURCES`, or `EXTERNAL`. */
  readonly errorType: string;
  /** Where in the statement, from 1; undefined where it does not say. */
  readonly line: number | undefined;
  readonly column: number | undefined;
  constructor(error: object) {
    super(String(errorField(error, "message") ?? "Trino gave no reason."));
    this.errorName = String(errorField(error, "errorName") ?? "");
    this.errorType = String(errorField(error, "errorType") ?? "");
    const place = (error as { errorLocation?: unknown }).errorLocation;
    const line = errorField(place, "lineNumber");
    const column = errorField(place, "columnNumber");
    this.line = typeof line === "number" ? line : undefined;
    this.column = typeof column === "number" ? column : undefined;
  }
}

/** How values of nested types are written: rows as objects of their fields' names. */
type Nested = (value: unknown) => unknown;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Object.fromEntries defines each name, `__proto__` among them, as the object's own. */
const objectOf = (names: readonly string[], values: readonly unknown[]) =>
  Object.fromEntries(names.map((name, index) => [name, values[index] ?? null]));

/** The types an argument of a signature gives, each with its field's name in a row. */
function argumentsOf(signature: unknown): { name: string | null; type: unknown }[] {
  const given = isRecord(signature) ? signature.arguments : undefined;
  if (!Array.isArray(given)) return [];
  return given.map((argument: unknown) => {
    const value = isRecord(argument) ? argument.value : undefined;
    // A field's name is `{ "name": "a" }`, and a type's own argument the signature itself.
    if (isRecord(value) && "typeSignature" in value) {
      const field = isRecord(value.fieldName) ? value.fieldName.name : undefined;
      return { name: typeof field === "string" ? field : null, type: value.typeSignature };
    }
    return { name: null, type: value };
  });
}

/**
 * How values of a type are written, by its signature; undefined for one
 * that holds no row, whose values are written as Trino sends them. Trino
 * sends a row as an array of its fields' values.
 */
function nestedOf(signature: unknown): Nested | undefined {
  const base = isRecord(signature) ? signature.rawType : undefined;
  const parts = argumentsOf(signature);
  switch (base) {
    case "array": {
      const item = nestedOf(parts[0]?.type);
      if (item === undefined) return undefined;
      return (value) => (Array.isArray(value) ? value.map(item) : value);
    }
    case "map": {
      const item = nestedOf(parts[1]?.type);
      if (item === undefined) return undefined;
      return (value) =>
        isRecord(value) && !isRawNumber(value)
          ? Object.fromEntries(Object.entries(value).map(([key, held]) => [key, item(held)]))
          : value;
    }
    case "row": {
      const fields = parts.map((part) => nestedOf(part.type));
      const names = parts.flatMap((part) => (part.name === null ? [] : [part.name]));
      // Fields without names, or two of one name, are told apart by their places alone.
      const named = names.length === parts.length && new Set(names).size === names.length;
      return (value) => {
        if (!Array.isArray(value)) return value;
        const held = value.map((each: unknown, index) => fields[index]?.(each) ?? each);
        return named ? objectOf(names, held) : held;
      };
    }
    default:
      return undefined;
  }
}

/** A value as text: a number by its digits, anything nested as JSON. */
const plain = (value: unknown): DriverValue => {
  if (value === null || value === undefined) return null;
  if (isRawNumber(value)) return value.rawJSON;
  if (typeof value === "string" || typeof value === "boolean") return value;
  return JSON.stringify(value);
};

const missing = (value: unknown): value is null | undefined =>
  value === null || value === undefined;

const misfit = () => new UnreadableAnswer("A value is not what its column's type is.");

/** A double, which JSON has no number for where it is not finite: `"NaN"`, `"-Infinity"`. */
const double = (value: unknown): number | null => {
  if (missing(value)) return null;
  if (isRawNumber(value)) return Number(value.rawJSON);
  if (typeof value === "string" && /^(?:NaN|-?Infinity)$/.test(value)) return Number(value);
  throw misfit();
};

const boolean = (value: unknown): boolean | null => {
  if (missing(value)) return null;
  if (typeof value !== "boolean") throw misfit();
  return value;
};

/** A whole number, by its digits. */
const whole = (value: unknown): string | null => {
  if (missing(value)) return null;
  if (!isRawNumber(value) || !/^-?\d+$/.test(value.rawJSON)) throw misfit();
  return value.rawJSON;
};

/** Reads a value the protocol writes as text with `read`. */
const written =
  (read: (text: string) => DriverValue) =>
  (value: unknown): DriverValue => {
    if (missing(value)) return null;
    if (typeof value !== "string") throw misfit();
    return read(value);
  };

/** A decimal by its digits, which the protocol writes as text. */
const decimal = written((text) => {
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw misfit();
  return text;
});

/** The bytes base64 text stands for. */
const base64Bytes = (text: string): number =>
  Math.floor((text.length * 3) / 4) - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);

/**
 * Reads a value of a column from a row of a page, as `DriverValue` asks:
 * whole numbers and decimals as their digits, doubles as numbers, times as
 * text, binary values as their length, nested values as JSON whose rows
 * are objects of their fields. Refuses a value that is not of its type,
 * where the protocol has one form for the type.
 */
export function valueReader(column: TrinoColumn): (value: unknown) => DriverValue {
  switch (trinoBaseType(column.type)) {
    case "boolean":
      return boolean;
    case "integer":
      return whole;
    case "float":
      // As the double that is exactly the narrower float, not the shortest text of it read as a double.
      if (!/^double/i.test(column.type)) {
        return (value) => {
          const read = double(value);
          return read === null ? null : Math.fround(read);
        };
      }
      return double;
    case "decimal":
      return decimal;
    case "date":
      return written((text) => text);
    case "datetime":
      return written(isZoned(column.type) ? instant : toNanoseconds);
    case "time":
      return written(clockTime);
    case "binary":
      return written((text) => ({ byteLength: base64Bytes(text) }));
    case "json": {
      // A `json` value is sent as its own text; a nested one as JSON of its own.
      if (/^json$/i.test(column.type.trim())) return plain;
      const nested = nestedOf(column.signature);
      return (value) =>
        value === null || value === undefined
          ? null
          : JSON.stringify(nested === undefined ? value : nested(value));
    }
    default:
      return plain;
  }
}
