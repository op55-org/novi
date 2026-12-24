import { type BaseType, NoviError, type ParamKind, type TemporalStorage } from "@novi/core";
import { binaryText } from "../../batch-bytes.ts";
import type { DriverValue, SqlParam } from "../../types.ts";
import { countOf, listOf, objectOf, textOf } from "./json.ts";
import { UnreadableAnswer } from "./rows.ts";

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

/** Reads the `fields` of a schema. */
export function readFields(schema: unknown, depth = 0): Field[] {
  if (depth > MOST_DEPTH) throw new UnreadableAnswer("Records are nested too deeply.");
  return listOf(objectOf(schema).fields).map((entry) => {
    const field = objectOf(entry);
    const name = textOf(field.name);
    const given = textOf(field.type)?.toUpperCase();
    if (name === undefined || given === undefined) {
      throw new UnreadableAnswer("A field has no name or no type.");
    }
    const type = GOOGLE_SQL_NAMES[given] ?? given;
    const fields = type === "STRUCT" ? readFields(field, depth + 1) : [];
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
      // Named so that the dialect reads such a column without its collation.
      return collation === undefined
        ? sized
        : `${sized} COLLATE '${collation.replace(/['\\]/g, "")}'`;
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
    case "RANGE":
      return `RANGE<${textOf(objectOf(field.rangeElementType).type) ?? "?"}>`;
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

/** A `TIMESTAMP` in whole microseconds since 1970, as statements ask for them (`useInt64Timestamp`), in milliseconds. */
function instantOf(text: string): number | string {
  if (/^-?\d+$/.test(text)) {
    const micros = BigInt(text);
    const millis = micros / 1000n;
    // Division cuts toward zero; the millisecond that holds a time before 1970 is the one below.
    return Number(micros < 0n && micros % 1000n !== 0n ? millis - 1n : millis);
  }
  // Text, where the service writes a type of finer times so.
  return text.replace(/ UTC$/, "Z").replace(" ", "T");
}

/** A `FLOAT64`: digits, or the names of what is not a number. */
function doubleOf(text: string): number {
  const named = /^([-+]?)inf(?:inity)?$/i.exec(text);
  if (named !== null) return named[1] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (/^nan$/i.test(text)) return Number.NaN;
  const value = text.trim() === "" ? Number.NaN : Number(text);
  if (Number.isNaN(value)) throw new UnreadableAnswer("A number is not one.");
  return value;
}

/** One value of a type that is not a record, from the text the API sends every one as. */
function scalarOf(value: unknown, type: string): DriverValue {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new UnreadableAnswer("A value is not text.");
  switch (type) {
    case "INT64":
    case "NUMERIC":
    case "BIGNUMERIC":
      if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value)) {
        throw new UnreadableAnswer("A number is not one.");
      }
      return value;
    case "FLOAT64":
      return doubleOf(value);
    case "BOOL":
      if (!/^(?:true|false)$/i.test(value)) {
        throw new UnreadableAnswer("A true or false is neither.");
      }
      return value.toLowerCase() === "true";
    case "BYTES":
      return { byteLength: Buffer.byteLength(value, "base64") };
    case "TIMESTAMP":
      return instantOf(value);
    default:
      return value;
  }
}

/** The cells of a row or a record: `{"f": [{"v": …}, …]}`, as many as its fields. */
function cellsOf(row: unknown, fields: readonly Field[]): unknown[] {
  const cells = objectOf(row).f;
  if (!Array.isArray(cells) || cells.length !== fields.length) {
    throw new UnreadableAnswer("A row does not have the columns its result does.");
  }
  return cells.map((cell) => objectOf(cell).v);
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
      .map((item) => jsonOf(objectOf(item).v, one))
      .join(",")}]`;
  }
  if (value === null || value === undefined) return "null";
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
      return value === null || value === undefined ? null : jsonOf(value, field);
    }
    return scalarOf(value, field.type);
  });
}

/** The type an exact number is bound as: the narrowest that holds every digit of it. */
function exactType(digits: string): string {
  const match = /^[-+]?0*(\d*)(?:\.(\d*?)0*)?$/.exec(digits);
  const whole = match?.[1] ?? "";
  const places = match?.[2] ?? "";
  if (match !== null && places === "" && whole.length <= 19) {
    const value = BigInt(digits.replace(/^\+/, "").replace(/\..*$/, "") || "0");
    if (BigInt.asIntN(64, value) === value) return "INT64";
  }
  if (match !== null && whole.length <= 29 && places.length <= 9) return "NUMERIC";
  if (match !== null && whole.length <= 38 && places.length <= 38) return "BIGNUMERIC";
  throw new NoviError(
    "invalid-query",
    "BigQuery cannot hold one of this question's numbers exactly: it holds at most 38 digits before the point and 38 after it. Use a number within that.",
  );
}

/** The type a value is bound as, by what the compiler knew of it. */
function parameterType(value: SqlParam, kind: ParamKind | undefined): string {
  switch (kind) {
    case "text":
    case "zone":
      return "STRING";
    case "integer":
      return "INT64";
    case "number":
      return "FLOAT64";
    case "exact":
      return exactType(String(value));
    case "boolean":
      return "BOOL";
    case "date":
      return "DATE";
    case "local":
      return "DATETIME";
    case "instant":
      return "TIMESTAMP";
    default:
      // A value given with no kind: by what it is.
      if (typeof value === "number") return Number.isSafeInteger(value) ? "INT64" : "FLOAT64";
      return typeof value === "boolean" ? "BOOL" : "STRING";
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
    return {
      name: `p${index + 1}`,
      parameterType: { type: parameterType(value, kinds[index]) },
      parameterValue: { value: String(value) },
    };
  });
}
