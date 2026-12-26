import type { BaseType } from "@novi/core";
import { errorField } from "../../errors.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import type { DriverValue } from "../../types.ts";
import { fieldOf } from "../trino-family/fields.ts";
import { clockTime, instant, toNanoseconds } from "../trino-family/times.ts";
import { isZoned, trinoBaseType } from "../trino-family/types.ts";

/**
 * What Athena's API says: how a query is doing, a result's columns, and its
 * values, each of which Athena gives as text (`Datum.VarCharValue`) or, for a
 * missing one, not at all.
 */

export const textOf = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** A list an answer is nothing without: one left out is no empty one. */
export function givenList(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new UnreadableAnswer(`An answer gives no list of ${what}.`);
  return value;
}

/** The token of the page after this one; null on the last. */
export function tokenOf(answer: unknown): string | null {
  const token = fieldOf(answer, "NextToken");
  if (token === undefined || token === null) return null;
  if (typeof token !== "string" || token === "") {
    throw new UnreadableAnswer("A page names the next by something that is no token.");
  }
  return token;
}

/** An answer AWS, or what stands before it, refused a request with. */
export class AthenaRefusal extends Error {
  readonly status: number;
  /** The error's type, as AWS names it (`InvalidRequestException`); empty where the answer names none. */
  readonly type: string;
  /** The operation refused, which is also the permission it asks for (`StartQueryExecution`). */
  readonly operation: string;
  /** The bytes of the whole body, where the message is only its head. */
  readonly bytes: number | undefined;
  constructor(
    refused: { status: number; type: string; operation: string; bytes?: number | undefined },
    message: string,
  ) {
    super(message);
    this.status = refused.status;
    this.type = refused.type;
    this.operation = refused.operation;
    this.bytes = refused.bytes;
  }
}

/** A request Athena did not answer in time. */
export class AthenaSilence extends Error {
  constructor(ms: number) {
    super(`Athena did not answer within ${ms / 1000} seconds`);
  }
}

/** A query Athena failed or cancelled, as `GetQueryExecution` tells of it. */
export class AthenaFailure extends Error {
  readonly state: "FAILED" | "CANCELLED";
  /** Its number in "Athena error catalog"; null where Athena gives none. */
  readonly errorType: number | null;
  constructor(state: "FAILED" | "CANCELLED", message: string, errorType: number | null) {
    super(message);
    this.state = state;
    this.errorType = errorType;
  }
}

/** How a query is doing (`GetQueryExecution`). */
export interface Execution {
  state: string;
  /**
   * Whether it is a statement whose results begin with the columns' names
   * (`StatementType`); null where Athena does not say, which its reference allows.
   */
  headed: boolean | null;
  failure: AthenaFailure | null;
  /** Bytes it has scanned so far; null where Athena does not say. */
  scanned: number | null;
  /** Whether it ran on capacity the account reserved, which is not billed by what is scanned. */
  reserved: boolean;
}

/** The states a query ends in. */
const ENDS: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);

export const isOver = (execution: Execution): boolean => ENDS.has(execution.state);

/** How the query `id` is doing: an answer that is of another tells nothing of it. */
export function executionOf(answer: unknown, id: string): Execution {
  const execution = fieldOf(answer, "QueryExecution");
  if (fieldOf(execution, "QueryExecutionId") !== id) {
    throw new UnreadableAnswer("An answer is of another query than the one asked about.");
  }
  const status = fieldOf(execution, "Status");
  const state = textOf(fieldOf(status, "State"));
  if (state === null) throw new UnreadableAnswer("A query has no state.");
  const statistics = fieldOf(execution, "Statistics");
  const scanned = errorField(statistics, "DataScannedInBytes");
  const failed = state === "FAILED" || state === "CANCELLED";
  const kind = fieldOf(execution, "StatementType");
  const about = fieldOf(status, "AthenaError");
  const type = errorField(about, "ErrorType");
  return {
    state,
    headed: kind === "DML" ? true : kind === "DDL" || kind === "UTILITY" ? false : null,
    failure: failed
      ? new AthenaFailure(
          state,
          textOf(fieldOf(status, "StateChangeReason")) ??
            textOf(fieldOf(about, "ErrorMessage")) ??
            "Athena gave no reason.",
          typeof type === "number" ? type : null,
        )
      : null,
    scanned: typeof scanned === "number" ? scanned : null,
    reserved: typeof fieldOf(statistics, "DpuCount") === "number",
  };
}

/** A column of a result, as `GetQueryResults` describes it. */
export interface AthenaColumn {
  name: string;
  /** What Athena shows it as: its name, where it says nothing else. */
  label: string;
  /** Its type as Athena names it, a decimal's with its digits (`decimal(12,2)`). */
  type: string;
  baseType: BaseType;
}

/** What an answer says of a result's columns; undefined for one that says nothing of them. */
export function describedIn(answer: unknown): readonly unknown[] | undefined {
  const described = fieldOf(fieldOf(answer, "ResultSet"), "ResultSetMetadata");
  if (described === undefined) return undefined;
  return givenList(fieldOf(described, "ColumnInfo"), "a result's columns");
}

export function columnsOf(answer: unknown): readonly AthenaColumn[] {
  return givenList(describedIn(answer), "a result's columns").map((column) => {
    const name = fieldOf(column, "Name");
    const named = fieldOf(column, "Type");
    if (typeof name !== "string" || typeof named !== "string") {
      throw new UnreadableAnswer("A column has no name or no type.");
    }
    const precision = errorField(column, "Precision");
    const type =
      /^decimal$/i.test(named) && precision !== undefined
        ? `${named}(${precision},${errorField(column, "Scale") ?? 0})`
        : named;
    const baseType = trinoBaseType(type);
    return {
      name,
      label: textOf(fieldOf(column, "Label")) ?? name,
      type,
      // An array, a map, or a row is written as text that is not JSON (`{a=1}`).
      baseType: baseType === "json" && !/^json$/i.test(type) ? "string" : baseType,
    };
  });
}

/** A row's values as Athena writes them, each a datum (`{ "VarCharValue": "…" }`); null for a missing one, whose datum is empty. */
export function rowOf(text: string): (string | null)[] {
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    throw new UnreadableAnswer("A row is not JSON.");
  }
  const data = fieldOf(row, "Data");
  if (!Array.isArray(data)) throw new UnreadableAnswer("A row is no list of values.");
  return data.map((datum: unknown) => {
    if (typeof datum === "object" && datum !== null && !Array.isArray(datum)) {
      const value = fieldOf(datum, "VarCharValue");
      if (typeof value === "string") return value;
      if (Object.keys(datum).length === 0) return null;
    }
    throw new UnreadableAnswer("A row holds something that is no value.");
  });
}

/** Whether a row is the names of its columns, which a DML statement's result begins with. */
export const isHeader = (
  row: readonly (string | null)[],
  columns: readonly AthenaColumn[],
): boolean =>
  row.length === columns.length &&
  columns.every(({ name, label }, index) => {
    const shown = row[index]?.toLowerCase();
    return shown === name.toLowerCase() || shown === label.toLowerCase();
  });

/**
 * The bytes of a binary value: written as pairs of hexadecimal digits with
 * spaces between them, or else counted as the text they are written as.
 */
const bytesIn = (text: string): number =>
  text === "" || /^[0-9a-f]{2}(?: [0-9a-f]{2})*$/i.test(text)
    ? Math.ceil(text.length / 3)
    : Buffer.byteLength(text);

const DAY = "[+-]?\\d{4,}-\\d\\d-\\d\\d";
const CLOCK = "\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?";
/** How Athena writes a value of each type that has one form; the others are read as whatever text they are. */
const WRITTEN = {
  boolean: /^(?:true|false)$/,
  integer: /^-?\d+$/,
  decimal: /^-?\d+(?:\.\d+)?$/,
  float: /^(?:NaN|-?Infinity|-?\d+(?:\.\d*)?(?:E[+-]?\d+)?)$/i,
  date: new RegExp(`^${DAY}$`),
  time: new RegExp(`^${CLOCK}$`),
  datetime: new RegExp(`^${DAY} ${CLOCK}$`),
  zoned: new RegExp(`^${DAY} ${CLOCK} \\S+$`),
} as const;

/** Reads values with `read` where they are written as `form` says; another is no value of its column. */
const checked =
  (form: RegExp, read: (text: string) => DriverValue) =>
  (text: string): DriverValue => {
    if (!form.test(text)) {
      throw new UnreadableAnswer("A value is not written as its column's type is.");
    }
    return read(text);
  };

const asWritten = (text: string): string => text;

/** Reads a column's values from their text, as `DriverValue` asks; refuses one that is not of its type. */
export function valueReader(column: AthenaColumn): (text: string) => DriverValue {
  switch (column.baseType) {
    case "boolean":
      return checked(WRITTEN.boolean, (text) => text === "true");
    case "integer":
      return checked(WRITTEN.integer, asWritten);
    case "decimal":
      return checked(WRITTEN.decimal, asWritten);
    case "float":
      // `NaN` and `Infinity` are written so. A narrower float is the double that is exactly it.
      return checked(
        WRITTEN.float,
        /^double/i.test(column.type) ? Number : (text) => Math.fround(Number(text)),
      );
    case "date":
      return checked(WRITTEN.date, asWritten);
    case "datetime":
      return isZoned(column.type)
        ? checked(WRITTEN.zoned, instant)
        : checked(WRITTEN.datetime, toNanoseconds);
    case "time":
      return checked(WRITTEN.time, clockTime);
    case "binary":
      return (text) => ({ byteLength: bytesIn(text) });
    default:
      return asWritten;
  }
}
