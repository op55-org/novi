import {
  type ColumnInput,
  encodedCategory,
  type GroupAggregate,
  max,
  type RowView,
  rowTotals,
  rowView,
  type Schema,
  sum,
  table,
  time,
} from "herceg";
import { barCell, type GridColumn, type GridModelOptions } from "herceg/grid/model";
import type { PivotGridModelOptions } from "herceg/grid/pivot";
import { type PivotValue, pivotRows, type RowPivot } from "herceg/pivot";
import type { CellClick, PivotCellClick } from "./click.ts";
import type { GridDrawing, PivotDrawing } from "./contracts.ts";
import type { HercegTable } from "./table.ts";

/** One column of a table drawing, as the web app lays it out. */
export interface GridColumnDescription {
  /** The result column it shows. */
  column: string;
  /** Its header; the column's label from the field rules when left out. */
  title?: string | undefined;
  /** CSS pixels. */
  width?: number | undefined;
  hidden: boolean;
  /** Whether the column is a measure: the totals row's label never stands under one. */
  measure: boolean;
  /** Draws a bar behind each number, from 0 within the column's values. */
  bar: boolean;
  /** Colors each cell by the thresholds and mappings of the column's display. */
  colored: boolean;
}

/**
 * The options of a Herceg grid model for a table drawing over a result's
 * table: its view of the rows, its columns, field rules, and totals. The
 * caller owns the view (to sort and filter) and makes the model with
 * `createGridModel` from `herceg/grid/model`. A page that keeps its model
 * as settings change passes the model's view, so the totals are of it and
 * the new columns, fields, totals, and totals label apply to the model
 * (`setColumns`, `update`) without losing its sort or scroll.
 *
 * The totals row's label ("Total") stands under the first shown column
 * that is not a measure, wherever columns are moved, hidden, or pinned;
 * with none shown there is no label, and the row keeps its accessible name.
 */
export function gridModelOptions(
  drawing: GridDrawing,
  table: HercegTable,
  view: RowView<Schema> = rowView(table),
): GridModelOptions {
  const data = view;
  const columns: GridColumn[] = drawing.columns.map((description) => {
    const column: GridColumn = {
      field: description.column,
      hidden: description.hidden,
      ...(description.title !== undefined ? { title: description.title } : {}),
      ...(description.width !== undefined ? { width: description.width } : {}),
      ...(description.bar ? { cell: barCell() } : {}),
      ...(description.colored ? { encode: { fill: { field: description.column } } } : {}),
      ...(drawing.totals?.[description.column] !== undefined
        ? { aggregate: description.column }
        : {}),
    };
    return column;
  });
  const options: GridModelOptions = {
    data,
    columns,
    fields: drawing.fields,
    timeZone: drawing.timeZone,
    locale: drawing.locale,
    // Column ids are their fields. Herceg takes the first of these that is shown.
    totalsLabel: {
      column: drawing.columns
        .filter((description) => !description.measure)
        .map((description) => description.column),
    },
  };
  if (drawing.totals !== null && Object.keys(drawing.totals).length > 0) {
    const ops: Record<string, GroupAggregate> = {};
    for (const name of Object.keys(drawing.totals)) ops[name] = sum(name);
    options.totals = rowTotals(data, { ops });
  }
  return options;
}

/**
 * The options of a Herceg pivot grid model for a pivot drawing. Cells are
 * sums of their rows' values, and totals add the cells up, which is right
 * for the measures a pivot offers totals of; a drawing of one row per cell
 * without totals shows each cell's value as it is (`PivotDrawing.cells`).
 * A missing key of either grouping is a row or column of its own, written
 * as the rules write the empty group. `table` is `toHercegTable(result)`.
 */
export function pivotModelOptions(
  drawing: PivotDrawing,
  table: HercegTable,
): PivotGridModelOptions {
  const ops: Record<string, GroupAggregate> = {};
  const aggregates: Record<string, { title: string }> = {};
  const apart = new Set((drawing.apart ?? []).map((entry) => entry.column));
  for (const measure of drawing.measures) {
    // A measure kept apart is never added: its cells of one row show it.
    ops[measure.column] =
      drawing.cells === "value" || apart.has(measure.column)
        ? max(measure.column)
        : sum(measure.column);
    aggregates[measure.column] = { title: measure.title };
  }
  const data =
    apart.size > 0 || (drawing.leftOut?.length ?? 0) > 0
      ? sharedCellsEmptied(table, drawing, apart)
      : table;
  const fields = [
    ...drawing.fields,
    ...(drawing.apart ?? []).map((entry) => ({ match: entry.column, missing: entry.several })),
  ];
  const pivot = pivotRows(rowView(data), {
    rows: drawing.rows,
    pivot: drawing.pivot,
    ops,
    ...(drawing.totals ? { totals: true } : {}),
  });
  return {
    data: pivot,
    aggregates,
    fields,
    timeZone: drawing.timeZone,
    locale: drawing.locale,
  };
}

/**
 * The table with the measures kept apart emptied in every row that shares
 * its cell with another, so a cell of several of them shows none, and the
 * rows the drawing leaves out (`PivotDrawing.leftOut`) gone.
 */
function sharedCellsEmptied(
  source: HercegTable,
  drawing: PivotDrawing,
  apart: ReadonlySet<string>,
): HercegTable {
  const key = (row: number) =>
    JSON.stringify([source.value(drawing.rows, row), source.value(drawing.pivot, row)]);
  const counts = new Map<string, number>();
  for (let row = 0; row < source.length; row++) {
    counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  }
  const out = new Set(drawing.leftOut ?? []);
  const rows: number[] = [];
  for (let row = 0; row < source.length; row++) if (!out.has(row)) rows.push(row);
  const columns: Record<string, ColumnInput> = {};
  for (const name of new Set([
    drawing.rows,
    drawing.pivot,
    ...drawing.measures.map((m) => m.column),
  ])) {
    const kind = source.kind(name);
    if (kind === "category") {
      const own = source.categories(name);
      columns[name] = encodedCategory(
        Int32Array.from(rows, (row) => own.codes[row] ?? -1),
        [...own.dictionary],
      );
      continue;
    }
    const values = source.numbers(name);
    const shared = apart.has(name);
    const kept = Float64Array.from(rows, (row) =>
      shared && (counts.get(key(row)) ?? 0) > 1 ? Number.NaN : (values[row] ?? Number.NaN),
    );
    columns[name] = kind === "time" ? time(kept) : kept;
  }
  return table(columns, { origin: source });
}

/** A cell of a table drawing's grid, as Herceg's grid model and its click name it. */
export interface GridCellAt {
  /** The row's index in the grid now (`GridInputEvent.rowIndex`). */
  rowIndex: number;
  /** The column's id: a table drawing's columns are named by their field. */
  column: string;
}

/**
 * A click on a table drawing's grid as a `CellClick`: the row's position
 * in the result (the grid's rows are the result's table, sorted or not)
 * and the column's name. Undefined for a row no longer in the grid.
 */
export function gridCellClick(
  model: { readonly rowCount: number; rowAt(rowIndex: number): number },
  at: GridCellAt,
): CellClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.rowAt(at.rowIndex);
  return row >= 0 ? { kind: "cell", row, column: at.column } : undefined;
}

/**
 * A click on a pivot drawing's grid as a `PivotCellClick`: the value of
 * the rows grouping the clicked row stands for, and for a value column the
 * value across and the measure, for a totals column the measure alone.
 * `pivot` is the pivot the model shows (`pivotModelOptions(...).data`).
 * Undefined for a row no longer in the grid, and for the totals row,
 * which stands for no one value.
 */
export function pivotCellClick(
  pivot: RowPivot,
  model: {
    readonly rowCount: number;
    row(rowIndex: number): { kind: "row" } | { kind: "group"; key: readonly PivotValue[] };
  },
  at: GridCellAt,
): PivotCellClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  // A pivot's rows are the groups of its rows field: the key is that field's value.
  const row = model.row(at.rowIndex);
  if (row.kind !== "group" || row.key.length === 0) return undefined;
  const rows = row.key[0] ?? null;
  const column = pivot.read().column(at.column);
  if (column === undefined) return { kind: "pivot-cell", rows };
  if (column.kind === "total") {
    return { kind: "pivot-cell", rows, measure: column.aggregate.name };
  }
  return { kind: "pivot-cell", rows, pivot: column.value, measure: column.aggregate.name };
}
