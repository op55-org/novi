import type { BaseType, ColumnDecoding } from "@novi/core";
import { binaryText, isOversize } from "./batch-bytes.ts";
import type { DriverValue, FileText, RunColumn } from "./types.ts";

/**
 * The text of a downloaded file's rows: the one place that says how a value
 * is written in a CSV or a line of JSON, used by the server and by a process
 * that writes its rows itself (`RunOptions.file`), so a file is the same
 * bytes wherever its rows were written.
 */

/**
 * How long a part of a file's text is, in UTF-16 units, but for what its
 * last row passes it by: its values and its columns' keys, as one row
 * written anywhere takes. A batch's bytes do not bound its text, which has
 * every key in every line of JSON. A process that writes a part sees to its
 * other statements before the next, and at this length they wait no longer
 * than for rows sent as values.
 */
const PART_UNITS = 512 * 1024;

/** How the values of one column of a file are written. */
export interface FileColumn {
  baseType: BaseType;
  /** For a temporal column, how its numbers are read (`ColumnDecoding.time`); `auto` without one. */
  time: NonNullable<ColumnDecoding["time"]> | "auto" | null;
}

/** How a result's column is written, by the statement's decoding of it where it has one. */
export function fileColumn(column: RunColumn, decoding: ColumnDecoding | undefined): FileColumn {
  const baseType = decoding?.baseType ?? column.baseType;
  const temporal = baseType === "date" ? "date" : baseType === "datetime" ? "auto" : null;
  return { baseType, time: decoding?.time ?? temporal };
}

/** Epoch milliseconds a `Date` can hold. */
const EPOCH_LIMIT = 8.64e15;
/** A plain number as people write one: a spreadsheet reads it as a number, never a formula. */
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
/** A number in JSON's own grammar, which can be written as it is. */
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]?\d+)?$/i;
/** What makes a spreadsheet read a cell as a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;
/** What a CSV cell may not hold, or not begin with, to be written as it is. */
const CSV_MARKS = /^[=+\-@\t]|[",\r\n]/;

/**
 * A value as text, exactly as the data source gave it. `bare` when JSON
 * may hold it unquoted: a number written as digits, or a boolean. Null
 * stays null.
 */
function exact(value: DriverValue, column: FileColumn): { text: string; bare: boolean } | null {
  if (value === null) return null;
  if (typeof value === "string") {
    const numeric =
      column.baseType === "integer" || column.baseType === "decimal" || column.baseType === "float";
    return { text: value, bare: numeric && JSON_NUMBER.test(value) };
  }
  if (typeof value === "bigint") return { text: value.toString(), bare: true };
  if (typeof value === "boolean") return { text: String(value), bare: true };
  if (typeof value === "number") {
    if (column.time !== null && Number.isFinite(value) && Math.abs(value) <= EPOCH_LIMIT) {
      const iso = new Date(value).toISOString();
      if (column.time === "date") return { text: iso.slice(0, 10), bare: false };
      if (column.time === "instant" || column.time === "auto") return { text: iso, bare: false };
      // A local time: the wall clock the number stands for, without a zone.
      return { text: iso.slice(0, -1), bare: false };
    }
    return { text: String(value), bare: Number.isFinite(value) };
  }
  if ("byteLength" in value) return { text: binaryText(value.byteLength), bare: false };
  return { text: "", bare: false };
}

/** A value as a CSV has it before its cell is escaped; null for a missing one. */
export const exactText = (value: DriverValue, column: FileColumn): string | null =>
  exact(value, column)?.text ?? null;

/** One CSV cell: escaped against formulas, quoted when it must be. */
export function csvCell(text: string | null): string {
  if (text === null) return "";
  if (!CSV_MARKS.test(text)) return text;
  const safe = FORMULA_START.test(text) && !PLAIN_NUMBER.test(text) ? `'${text}` : text;
  // Split and joined, for one string of a long text: replaced, it stays a chain of its pieces.
  return /[",\r\n]/.test(safe) ? `"${safe.split('"').join('""')}"` : safe;
}

/** Whether `value` is a number a CSV holds as its digits: finite, and no time. */
const isPlainNumber = (value: DriverValue, column: FileColumn): value is number | bigint =>
  typeof value === "bigint" ||
  (typeof value === "number" && column.time === null && Number.isFinite(value));

/** A row of a CSV, its line's end with it. */
export function csvRow(values: readonly DriverValue[], columns: readonly FileColumn[]): string {
  let line = "";
  for (const [index, column] of columns.entries()) {
    const value = values[index] ?? null;
    if (index > 0) line += ",";
    if (typeof value === "string") line += csvCell(value);
    else if (isPlainNumber(value, column)) line += value;
    else line += csvCell(exactText(value, column));
  }
  return `${line}\r\n`;
}

/** A row as a line of JSON, each value under its column's key, which is JSON itself. */
export function jsonRow(
  values: readonly DriverValue[],
  columns: readonly FileColumn[],
  keys: readonly string[],
): string {
  const parts = columns.map((column, index) => {
    const value = exact(values[index] ?? null, column);
    const json = value === null ? "null" : value.bare ? value.text : JSON.stringify(value.text);
    return `${keys[index]}:${json}`;
  });
  return `{${parts.join(",")}}\n`;
}

/**
 * The first rows a file takes, as its text: a CSV's, or lines of JSON under
 * `keys`. It is one part of the file: of `maxRows` at most, and ending with
 * the row that brings it to `PART_UNITS`. It ends before a row a value was
 * kept out of, which is for the file's reader to say, as the one past
 * `maxRows` is.
 */
export function fileText(
  rows: readonly DriverValue[][],
  columns: readonly FileColumn[],
  maxRows: number,
  keys?: readonly string[],
): FileText {
  let text = "";
  let count = 0;
  for (const row of rows) {
    if (count === maxRows || text.length >= PART_UNITS || row.some(isOversize)) break;
    text += keys === undefined ? csvRow(row, columns) : jsonRow(row, columns, keys);
    count++;
  }
  return { text, rows: count };
}
