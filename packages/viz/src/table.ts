import type { ColumnData, ResultColumn, ResultSet } from "@novi/core";
import { type ColumnInput, encodedCategory, type Schema, type Table, table, time } from "herceg";

/**
 * A result as a Herceg table: one field per result column, named by the
 * column's name, made once per run and shared by every chart and grid that
 * draws the result.
 *
 * | Encoding | Field |
 * | --- | --- |
 * | `f64` | A number field over a `Float64Array`; missing values are NaN. |
 * | `epoch-ms` | A time field; missing values are NaN. |
 * | `dict` | A category field over the codes and dictionary as they are. |
 * | `string` | A category field, labels in order of first appearance. |
 * | `bool` | A category field of `"true"` and `"false"` (`fieldRules` writes them "Yes" and "No"). |
 */
export type HercegTable = Table<Schema>;

/** The labels a boolean column's values take in its Herceg field. */
export const TRUE_LABEL = "true";
export const FALSE_LABEL = "false";

interface Cached {
  /** The result the table was made from: a run id read again with other data makes another. */
  result: WeakRef<ResultSet>;
  table: WeakRef<HercegTable>;
}

// Tables by run id. Held weakly: a table lives while something draws it,
// and is made again when asked for after it was collected.
const cache = new Map<string, Cached>();
const PRUNE_AT = 64;

/**
 * The result's Herceg table, made once per run id (and per result object:
 * the same run id read again is the same table only for the same result).
 */
export function toHercegTable(result: ResultSet): HercegTable {
  const cached = cache.get(result.runId);
  const table = cached?.table.deref();
  if (cached && table && cached.result.deref() === result) return table;
  const made = makeTable(result);
  if (cache.size >= PRUNE_AT) prune();
  cache.set(result.runId, { result: new WeakRef(result), table: new WeakRef(made) });
  return made;
}

function prune(): void {
  for (const [runId, entry] of cache) {
    if (entry.table.deref() === undefined || entry.result.deref() === undefined) {
      cache.delete(runId);
    }
  }
  // Still full: forget the oldest half; they are made again if asked for.
  if (cache.size >= PRUNE_AT) {
    let drop = cache.size / 2;
    for (const runId of cache.keys()) {
      if (drop-- <= 0) break;
      cache.delete(runId);
    }
  }
}

function makeTable(result: ResultSet): HercegTable {
  const columns: Record<string, ColumnInput> = {};
  result.columns.forEach((column, index) => {
    columns[column.name] = fieldOf(column, result.data[index], result.rowCount);
  });
  return table(columns);
}

/** One result column as a Herceg column input. */
export function fieldOf(
  column: Pick<ResultColumn, "encoding" | "name">,
  data: ColumnData | undefined,
  rowCount: number,
): ColumnInput {
  switch (column.encoding) {
    case "f64":
      return numbers(data, rowCount);
    case "epoch-ms":
      return time(numbers(data, rowCount));
    case "dict": {
      if (data !== undefined && !Array.isArray(data)) {
        const codes = new Int32Array(rowCount);
        for (let row = 0; row < rowCount; row++) {
          const code = data.codes[row] ?? -1;
          codes[row] = code >= 0 && code < data.dictionary.length ? code : -1;
        }
        return encodedCategory(codes, data.dictionary);
      }
      return labels(data, rowCount);
    }
    case "string":
      return labels(data, rowCount);
    case "bool":
      return labels(data, rowCount);
  }
}

function numbers(data: ColumnData | undefined, rowCount: number): Float64Array {
  const out = new Float64Array(rowCount);
  for (let row = 0; row < rowCount; row++) {
    const value = Array.isArray(data) ? data[row] : undefined;
    out[row] = typeof value === "number" ? value : Number.NaN;
  }
  return out;
}

/**
 * Text and booleans as category labels, with an empty dictionary when there
 * are no rows (Herceg reads an empty array as a number column).
 */
function labels(data: ColumnData | undefined, rowCount: number): ColumnInput {
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const codes = new Int32Array(rowCount);
  for (let row = 0; row < rowCount; row++) {
    const value = Array.isArray(data) ? data[row] : undefined;
    const label =
      typeof value === "string"
        ? value
        : typeof value === "boolean"
          ? value
            ? TRUE_LABEL
            : FALSE_LABEL
          : typeof value === "number"
            ? String(value)
            : null;
    if (label === null) {
      codes[row] = -1;
      continue;
    }
    let code = index.get(label);
    if (code === undefined) {
      code = dictionary.length;
      dictionary.push(label);
      index.set(label, code);
    }
    codes[row] = code;
  }
  return encodedCategory(codes, dictionary);
}
