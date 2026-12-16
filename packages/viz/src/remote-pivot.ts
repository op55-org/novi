import {
  pivotColumns as names,
  type ResultSet,
  type ViewGroupValue,
  type ViewPivot,
  type ViewWindow,
  type ViewWindowAnswer,
  valueAt,
} from "@novi/core";
import {
  type GridNamedAggregate,
  type GridSchema,
  GridSourceError,
  type PivotRequest,
  type PivotRow,
  type PivotWindow,
  type RemotePivotModel,
} from "herceg/grid/remote";
import type { RowClick } from "./click.ts";
import type { PivotDrawing } from "./contracts.ts";
import { clickedNumber, digitsOf } from "./exact.ts";
import type { GridCellAt } from "./grid.ts";
import type { TableSource } from "./remote.ts";
import { FALSE_LABEL, rawKey, TRUE_LABEL, visibleKey } from "./table.ts";

type Key = string | number | null;

/** A pivot's fixed columns and totals, and the places reached in its rows. */
export interface PivotReading {
  pivot: ViewPivot;
  schema: GridSchema;
  keys: ViewGroupValue[];
  across: Key[];
  list: { total: number; places: Map<number, string> };
  totals: ResultSet;
  /** The grid holds the values. Keep only the distinction a click needs. */
  counts: Map<number, Uint8Array>;
  single(row: number, key: Key): boolean | undefined;
}

function changed(): never {
  throw new GridSourceError(
    "snapshot-expired",
    "The rows of this pivot changed. Refresh the table.",
  );
}

function readRow(result: ResultSet) {
  const data = new Map(result.columns.map(({ name }, i) => [name, result.data[i]]));
  return (row: number, name: string) => valueAt(data.get(name) ?? changed(), row);
}

/** Labels identify exact numbers. No double is substituted for an identifier. */
function keyOf(schema: GridSchema, field: string, value: ViewGroupValue): Key {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? TRUE_LABEL : FALSE_LABEL;
  if (schema.fields[field] === "category") return visibleKey(String(value));
  if (typeof value === "string" && digitsOf(Number(value)) !== digitsOf(value))
    throw new GridSourceError(
      "unsupported-query",
      "These keys have too many digits to tell apart. Choose another grouping.",
    );
  return Number(value);
}

/** Open the two axes of one reading, fetching its counts and requested totals once. */
export async function openPivot(
  pivot: ViewPivot,
  schema: GridSchema,
  ask: (window: ViewWindow) => Promise<ViewWindowAnswer>,
): Promise<PivotReading> {
  const keys: ViewGroupValue[] = [];
  let after: string | null = null;
  let more = false;
  do {
    const answer: ViewWindowAnswer = await ask({
      part: "across",
      keys: [...keys],
      limit: pivot.maxKeys - keys.length,
      after,
      skip: 0,
    });
    const read = readRow(answer.result);
    for (let i = 0; i < answer.result.rowCount; i++) keys.push(read(i, names.key));
    more = answer.more;
    if (!more || keys.length === pivot.maxKeys) break;
    if (!answer.next || !answer.result.rowCount || answer.stop)
      throw new GridSourceError(
        "unsupported-query",
        answer.stop ?? "These columns cannot be read. Filter the table.",
      );
    after = answer.next;
  } while (more);
  const totals = (await ask({ part: "totals", keys })).result;
  const read = readRow(totals);
  const total = Number(read(0, names.rows));
  const acrossCount = Number(read(0, names.across));
  const truncated = acrossCount > keys.length;
  if (
    !Number.isSafeInteger(total) ||
    !Number.isSafeInteger(acrossCount) ||
    more !== truncated ||
    keys.length > acrossCount
  )
    changed();
  const across = keys.map((key) => keyOf(schema, pivot.across.column, key));
  const counts = new Map<number, Uint8Array>();
  return {
    pivot,
    schema,
    keys,
    across,
    list: { total, places: new Map() },
    totals,
    counts,
    single(row, key) {
      const index = across.indexOf(key);
      if (index < 0) return undefined;
      for (const [offset, page] of counts) {
        const at = (row - offset) * keys.length + index;
        if (at >= 0 && at < page.length) return page[at] === 1;
      }
      return undefined;
    },
  };
}

/** A page for Herceg. An absent combination and a present row without a value are different. */
export function pivotPage(
  request: PivotRequest,
  snapshot: string,
  held: PivotReading,
  results: ResultSet[],
): PivotWindow {
  const { pivot, schema, across, totals, list } = held;
  const down = pivot.by[0]?.column ?? changed();
  const vector = (read: ReturnType<typeof readRow>, row: number, key?: number) => {
    const values = pivot.aggregates.map((_, i) =>
      read(row, key === undefined ? names.total(i) : names.cell(key, i)),
    );
    const numbers = values.map((value) =>
      value === null || !Number.isFinite(Number(value)) ? null : Number(value),
    );
    const digits = values.map((value, i) =>
      typeof value === "string" && numbers[i] !== null ? (digitsOf(value) ?? null) : null,
    );
    return { values: numbers, digits };
  };
  const acrossCount = Number(readRow(totals)(0, names.across));
  const rows: PivotRow[] = [];
  const counts = new Uint8Array(
    results.reduce((size, result) => size + result.rowCount, 0) * across.length,
  );
  for (const result of results) {
    const read = readRow(result);
    for (let row = 0; row < result.rowCount; row++) {
      const key = keyOf(schema, down, read(row, names.key));
      const cells = across.map((_, i) => {
        const n = Number(read(row, names.count(i)));
        counts[rows.length * across.length + i] = Math.min(2, n);
        return n ? vector(read, row, i) : null;
      });
      if (cells.every((cell) => !cell) && across.length === acrossCount) changed();
      const total = pivot.totals.columns ? vector(read, row) : undefined;
      rows.push({
        key: [key],
        cells: cells.map((cell) => cell?.values ?? null),
        cellDigits: cells.map((cell) => cell?.digits ?? null),
        ...(total ? { rowTotals: total.values, rowTotalsDigits: total.digits } : {}),
      });
    }
  }
  // At most 32 blocks of one byte per cell, separate from the grid's
  // loaded values. A click without its count cannot claim a single row.
  held.counts.delete(request.offset);
  held.counts.set(request.offset, counts);
  if (held.counts.size > 32) held.counts.delete(held.counts.keys().next().value ?? 0);
  const read = readRow(totals);

  const columns = pivot.totals.row ? across.map((_, i) => vector(read, 0, i)) : undefined;
  const grand = columns && pivot.totals.columns ? vector(read, 0) : undefined;
  return {
    kind: "pivot",
    revision: request.revision,
    snapshot,
    offset: request.offset,
    length: rows.length,
    total: list.total,
    across,
    acrossCount,
    truncated: acrossCount > across.length,
    rows,
    ...(columns
      ? {
          columnTotals: columns.map((cell) => cell.values),
          columnTotalsDigits: columns.map((cell) => cell.digits),
        }
      : {}),
    ...(grand ? { grandTotal: grand.values, grandTotalDigits: grand.digits } : {}),
  };
}

/** The measures the source computes by name, with their own displays. */
export function pivotAggregates(
  drawing: PivotDrawing,
  result: Pick<ResultSet, "columns">,
): GridNamedAggregate[] {
  return (drawing.apart ?? []).map(({ column }) => {
    const display: Record<string, unknown> = {};
    for (const { match, ...rule } of drawing.sourceFields ?? drawing.fields)
      if (match === column) Object.assign(display, rule);
    return {
      name: column,
      kind:
        result.columns.find((c) => c.name === column)?.encoding === "epoch-ms" ? "time" : "number",
      display,
    };
  });
}

/**
 * The vendored grid exposes a generated column's target only in its id.
 * Read the raw value from it, never a column position or formatted label.
 * A single record drills by its measure, a shared cell by its groupings.
 */
export function remotePivotClick(
  model: RemotePivotModel,
  source: TableSource,
  drawing: PivotDrawing,
  at: GridCellAt,
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  if (row.kind !== "row") return undefined;
  const values: Record<string, Key> = { [drawing.rows]: rawKey(row.key[0] ?? null) };
  if (!at.column.startsWith("[")) return { kind: "row", values };
  let id: unknown;
  try {
    id = JSON.parse(at.column);
  } catch {
    return undefined;
  }
  if (!Array.isArray(id)) return undefined;
  if (id[0] === "by" || id[0] === "total") return { kind: "row", values };
  const across: unknown = id[2];
  const measure: unknown = id.at(-1);
  if (
    id[0] !== "across" ||
    typeof measure !== "string" ||
    (across !== null && typeof across !== "number" && typeof across !== "string")
  )
    return undefined;
  const cell = model.cellAt(at.rowIndex, model.columnIndex(at.column));
  if (cell.value === undefined) return undefined;
  const keys = { ...values, [drawing.pivot]: rawKey(across) };
  const single = source.single?.(at.rowIndex, across);
  if (single === undefined) return undefined;
  if (!single) return { kind: "row", values: keys };
  const value =
    typeof cell.value === "number" ? clickedNumber(cell.value, cell.digits) : cell.value;
  return { kind: "row", values: { ...keys, [measure]: value }, column: measure };
}
