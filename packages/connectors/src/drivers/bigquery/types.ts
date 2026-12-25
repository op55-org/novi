import { type BaseType, NoviError, type ParamKind, type TemporalStorage } from "@novi/core";
import { binaryText } from "../../batch-bytes.ts";
import type { DriverValue, SqlParam } from "../../types.ts";
import { countOf, listOf, objectOf, textOf, UnreadableAnswer } from "./json.ts";

/** A field of a table or of a result, as the REST API's `TableFieldSchema` describes one. */
export interface Field {
  name: string;
  /** The type by its GoogleSQL name (`INT64`), whichever of its two the service sent (`INTEGER`). */
  type: string;
  /** Holds a list of values rather than one. */
  repeated: boolean;
  /** Never missing. */
  required: boolean;
  description: string | null;
  /** The fields of a record. */
  fields: readonly Field[];
  /** `GEOGRAPHY`, `STRING(20)`, `STRUCT<a INT64>`: the type as SQL writes it, with what limits it. */
  databaseType: string;
}

/** The names the API still uses for types GoogleSQL calls otherwise (`TableFieldSchema.type`). */
const GOOGLE_SQL_NAMES: Readonly<Record<string, string>> = {
  INTEGER: "INT64",
  FLOAT: "FLOAT64",
  BOOLEAN: "BOOL",
  RECORD: "STRUCT",
};

/** A record's or a list's type is shown to people; past this many characters its end is left out. */
const MOST_TYPE_TEXT = 1000;

/** The depth of records Novi reads: BigQuery's own limit is 15 (quotas, "Maximum nested column depth"). */
const MOST_DEPTH = 32;

/** A type's name as BigQuery writes one, one made since among them, which is shown to people. */
const TYPE_NAME = /^[A-Z][A-Z0-9_]{0,40}$/;
const MODES: ReadonlySet<unknown> = new Set([undefined, null, "NULLABLE", "REQUIRED", "REPEATED"]);

/** Reads the `fields` of a schema. */
export function readFields(schema: unknown, depth = 0): Field[] {
  if (depth > MOST_DEPTH) throw new UnreadableAnswer("Records are nested too deeply.");
  return listOf(objectOf(schema).fields).map((entry) => {
    const field = objectOf(entry);
    const name = textOf(field.name);
    const given = textOf(field.type)?.toUpperCase();
    if (name === undefined || given === undefined || !TYPE_NAME.test(given)) {
      throw new UnreadableAnswer("A field has no name or no type.");
    }
    if (!MODES.has(field.mode)) throw new UnreadableAnswer("A field has a mode there is none of.");
    const type = GOOGLE_SQL_NAMES[given] ?? given;
    const fields = type === "STRUCT" ? readFields(field, depth + 1) : [];
    if (type === "STRUCT" && fields.length === 0) {
      throw new UnreadableAnswer("A record has no fields.");
    }
    const repeated = field.mode === "REPEATED";
    const one = typeText(type, field, fields);
    return {
      name,
      type,
      repeated,
      required: field.mode === "REQUIRED",
      description: textOf(field.description) ?? null,
      fields,
      databaseType: repeated ? `ARRAY<${one}>` : one,
    };
  });
}

/** One value's type as SQL writes it, with its length, its digits, or its collation. */
function typeText(type: string, field: Record<string, unknown>, fields: readonly Field[]): string {
  switch (type) {
    case "STRING":
    case "BYTES": {
      const most = countOf(field.maxLength);
      const sized = most === undefined ? type : `${type}(${most})`;
      const collation = textOf(field.collation);
      if (collation === undefined) return sized;
      if (!/^[\w:-]{1,64}$/.test(collation)) {
        throw new UnreadableAnswer("A collation has a name there is none of.");
      }
      // Named so that the dialect reads such a column without its collation.
      return `${sized} COLLATE '${collation}'`;
    }
    case "NUMERIC":
    case "BIGNUMERIC": {
      const precision = countOf(field.precision);
      if (precision === undefined) return type;
      const scale = countOf(field.scale);
      return scale === undefined ? `${type}(${precision})` : `${type}(${precision}, ${scale})`;
    }
    case "TIMESTAMP":
      return countOf(field.timestampPrecision) === 12 ? "TIMESTAMP(12)" : type;
    case "RANGE": {
      const of = textOf(objectOf(field.rangeElementType).type) ?? "";
      if (!/^(?:DATE|DATETIME|TIMESTAMP)$/.test(of)) {
        throw new UnreadableAnswer("A range is of nothing BigQuery has ranges of.");
      }
      return `RANGE<${of}>`;
    }
    case "STRUCT": {
      const inner = fields.map((each) => `${each.name} ${each.databaseType}`).join(", ");
      return inner.length > MOST_TYPE_TEXT
        ? `STRUCT<${inner.slice(0, MOST_TYPE_TEXT)}…>`
        : `STRUCT<${inner}>`;
    }
    default:
      return type;
  }
}

const BASE_TYPES: Readonly<Record<string, BaseType>> = {
  INT64: "integer",
  FLOAT64: "float",
  NUMERIC: "decimal",
  BIGNUMERIC: "decimal",
  BOOL: "boolean",
  STRING: "string",
  BYTES: "binary",
  DATE: "date",
  DATETIME: "datetime",
  TIMESTAMP: "datetime",
  TIME: "time",
  JSON: "json",
  STRUCT: "json",
  // Read as the text BigQuery writes them as; the dialect compares them as that text.
  GEOGRAPHY: "string",
  INTERVAL: "string",
  RANGE: "string",
};

/** What a field's values are to Novi; a list is JSON, whatever it holds. */
export const baseTypeOf = (field: Field): BaseType =>
  field.repeated ? "json" : (BASE_TYPES[field.type] ?? "unknown");

/** How a field stores a time, where it does. */
export function temporalStorageOf(field: Field): TemporalStorage | null {
  if (field.repeated) return null;
  switch (field.type) {
    case "TIMESTAMP":
      return "instant";
    case "DATETIME":
      return "local";
    case "DATE":
      return "date";
    default:
      return null;
  }
}

/** The microseconds from the first to the last time a `TIMESTAMP` holds, 0001-01-01 to 9999-12-31. */
const FIRST_MICROS = -62_135_596_800_000_000n;
const LAST_MICROS = 253_402_300_799_999_999n;

/** Whether `text` is a whole number a type of 64 bits holds. */
const isInt64 = (text: string): boolean =>
  /^-?\d{1,19}$/.test(text) && BigInt.asIntN(64, BigInt(text)) === BigInt(text);

/**
 * A `TIMESTAMP` in milliseconds, from its whole microseconds since 1970, as
 * statements ask for them (`useInt64Timestamp`); one of finer times is
 * written as text by the service, and handed over as that.
 */
function instantOf(text: string): number | string {
  if (isInt64(text)) {
    const micros = BigInt(text);
    if (micros >= FIRST_MICROS && micros <= LAST_MICROS) {
      const millis = micros / 1000n;
      // Division cuts toward zero; the millisecond that holds a time before 1970 is the one below.
      return Number(micros < 0n && micros % 1000n !== 0n ? millis - 1n : millis);
    }
  }
  if (/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,12})?(?: UTC|Z)$/.test(text)) {
    return text.replace(/ UTC$/, "Z").replace(" ", "T");
  }
  throw new UnreadableAnswer("A time is not one.");
}

/** A `FLOAT64`: digits, or the names of what is not a number. */
function doubleOf(text: string): number {
  const named = /^([-+]?)inf(?:inity)?$/i.exec(text);
  if (named !== null) return named[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (/^nan$/i.test(text)) return Number.NaN;
  if (!DIGITS.test(text)) throw new UnreadableAnswer("A number is not one.");
  return Number(text);
}

/** A number in digits, with or without a point and an exponent. */
const DIGITS = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d{1,4})?$/i;

/** What the text of a value is of each type that has a form; one of any other type is its own text. */
const FORMS: Readonly<Record<string, (text: string) => boolean>> = {
  INT64: isInt64,
  NUMERIC: (text) => DIGITS.test(text),
  BIGNUMERIC: (text) => DIGITS.test(text),
  BOOL: (text) => /^(?:true|false)$/i.test(text),
  // Whole groups of four, as Google writes base64.
  BYTES: (text) => text.length % 4 === 0 && /^[A-Za-z0-9+/_-]*={0,2}$/.test(text),
  DATE: (text) => /^\d{4}-\d\d-\d\d$/.test(text),
  DATETIME: (text) => /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(text),
  TIME: (text) => /^\d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(text),
  JSON: (text) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  },
};

/** One value of a type that is not a record, from the text the API sends every one as. */
function scalarOf(value: unknown, type: string): DriverValue {
  if (value === null) return null;
  if (typeof value !== "string") throw new UnreadableAnswer("A value is not text.");
  if (FORMS[type]?.(value) === false) {
    throw new UnreadableAnswer("A value is not what its column's type says.");
  }
  switch (type) {
    case "FLOAT64":
      return doubleOf(value);
    case "BOOL":
      return value.toLowerCase() === "true";
    case "BYTES":
      return { byteLength: Buffer.byteLength(value, "base64") };
    case "TIMESTAMP":
      return instantOf(value);
    default:
      return value;
  }
}

/** A cell's value: every cell says one, a missing value as null. */
function cellValue(cell: unknown): unknown {
  const { v } = objectOf(cell);
  if (v === undefined) throw new UnreadableAnswer("A cell says no value.");
  return v;
}

/** The cells of a row or a record: `{"f": [{"v": …}, …]}`, as many as its fields. */
function cellsOf(row: unknown, fields: readonly Field[]): unknown[] {
  const cells = listOf(objectOf(row).f);
  if (cells.length !== fields.length) {
    throw new UnreadableAnswer("A row does not have the columns its result does.");
  }
  return cells.map(cellValue);
}

/**
 * A record or a list as JSON a person reads: its fields by their names (by
 * their place, where they have none), exact numbers with every digit, times
 * in ISO 8601, and bytes as how many there are.
 */
function jsonOf(value: unknown, field: Field): string {
  if (field.repeated) {
    const one = { ...field, repeated: false };
    return `[${listOf(value)
      .map((item) => jsonOf(cellValue(item), one))
      .join(",")}]`;
  }
  if (value === null) return "null";
  if (field.type === "STRUCT") {
    const cells = cellsOf(value, field.fields);
    const members = field.fields.map(
      (each, index) => `${JSON.stringify(each.name)}:${jsonOf(cells[index], each)}`,
    );
    return `{${members.join(",")}}`;
  }
  const scalar = scalarOf(value, field.type);
  switch (field.type) {
    // The digits as they were sent: read as a double, some would be lost.
    case "INT64":
    case "NUMERIC":
    case "BIGNUMERIC":
      return plainNumber(String(scalar));
    case "TIMESTAMP":
      return JSON.stringify(typeof scalar === "number" ? new Date(scalar).toISOString() : scalar);
    case "BYTES":
      return JSON.stringify(binaryText((scalar as { byteLength: number }).byteLength));
    case "FLOAT64":
      return Number.isFinite(scalar) ? String(scalar) : JSON.stringify(String(scalar));
    case "BOOL":
      return String(scalar);
    case "JSON":
      return String(scalar);
    default:
      return JSON.stringify(scalar);
  }
}

/** Digits as JSON writes a number: with no plus sign, and a digit either side of a point. */
const plainNumber = (digits: string): string =>
  digits
    .replace(/^\+/, "")
    .replace(/^(-?)\./, "$10.")
    .replace(/\.(?=e|$)/i, "");

/** Reads a row's JSON text (`PageReader.row`) as the driver hands rows over. */
export function readRow(text: string, fields: readonly Field[]): DriverValue[] {
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    throw new UnreadableAnswer("A row is not JSON.");
  }
  const cells = cellsOf(row, fields);
  return fields.map((field, index) => {
    const value = cells[index];
    if (field.repeated || field.type === "STRUCT") {
      return value === null ? null : jsonOf(value, field);
    }
    return scalarOf(value, field.type);
  });
}

/** A value as a parameter holds it: its type, and its text as that type is written. */
interface Bound {
  type: string;
  value: string;
}

/**
 * An exact number as the narrowest type that holds every digit of it,
 * written without the zeros that say nothing: `42.00` is the `INT64` `42`,
 * which with its point BigQuery would refuse as one.
 */
function exactNumber(digits: string): Bound {
  const match = /^([-+]?)0*(\d*)(?:\.(\d*?)0*)?$/.exec(digits);
  const [, sign, whole = "", places = ""] = match ?? [];
  const minus = sign === "-" && `${whole}${places}` !== "" ? "-" : "";
  const value = `${minus}${whole || "0"}${places && `.${places}`}`;
  if (match !== null && isInt64(value)) return { type: "INT64", value };
  if (match !== null && whole.length <= 29 && places.length <= 9) return { type: "NUMERIC", value };
  if (match !== null && whole.length <= 38 && places.length <= 38) {
    return { type: "BIGNUMERIC", value };
  }
  throw new NoviError(
    "invalid-query",
    "BigQuery cannot hold one of this question's numbers exactly: it holds at most 38 digits before the point and 38 after it. Use a number within that.",
  );
}

/** A value as it is bound, by what the compiler knew of it. */
function boundAs(value: Exclude<SqlParam, null>, kind: ParamKind | undefined): Bound {
  const as = (type: string): Bound => ({ type, value: String(value) });
  switch (kind) {
    case "text":
    case "zone":
      return as("STRING");
    case "integer":
      return as("INT64");
    case "number":
      return as("FLOAT64");
    case "exact":
      return exactNumber(String(value));
    case "boolean":
      return as("BOOL");
    case "date":
      return as("DATE");
    case "local":
      return as("DATETIME");
    case "instant":
      return as("TIMESTAMP");
    default:
      // A value given with no kind: by what it is.
      if (typeof value === "number") return as(Number.isSafeInteger(value) ? "INT64" : "FLOAT64");
      return as(typeof value === "boolean" ? "BOOL" : "STRING");
  }
}

/** A statement's value as the API takes one (`QueryParameter`). */
export interface QueryParameter {
  name: string;
  parameterType: { type: string };
  parameterValue: { value: string };
}

/**
 * A statement's values as its typed, named parameters:
 * `@p1` is the first. BigQuery takes no missing value as one, and the
 * compiler writes a missing value as `NULL`.
 */
export function queryParameters(
  params: readonly SqlParam[],
  kinds: readonly (ParamKind | undefined)[],
): QueryParameter[] {
  return params.map((value, index) => {
    if (value === null) {
      throw new NoviError(
        "invalid-query",
        "BigQuery takes no missing value as a parameter. Write NULL in the query itself instead.",
      );
    }
    const bound = boundAs(value, kinds[index]);
    return {
      name: `p${index + 1}`,
      parameterType: { type: bound.type },
      parameterValue: { value: bound.value },
    };
  });
}
