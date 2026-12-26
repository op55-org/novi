import type { ResultSet } from "@novi/core";
import {
  estimateText,
  type GroupKey,
  groupRows,
  type MeasureText,
  only,
  type RowView,
  rowTotals,
  rowView,
  type Schema,
} from "herceg";
import { barCell, type GridColumn, type GridModelOptions } from "herceg/grid/model";
import type { PivotGridModelOptions } from "herceg/grid/pivot";
import { PIVOT_LIMITS, type PivotValue, pivotRows, type RowPivot } from "herceg/pivot";
import { type CellClick, type PivotCellClick, type RowClick, rowsHolding } from "./click.ts";
import { columnNamed, type VizColumn } from "./columns.ts";
import type { GridDrawing, PivotDrawing } from "./contracts.ts";
import { carriedAsDigits, exactColumn } from "./exact.ts";
import { ExactGroups, ExactPivot, ExactTotals, GridSums } from "./grid-sums.ts";
import { recordByName } from "./records.ts";
import type { HercegTable } from "./table.ts";
import { STATIC_FONT } from "./theme.ts";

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
 * CSS pixels a grid's column of `column` takes where no one set its width:
 * enough for its kind of values written in full (a date and time, a
 * number), wider for text. Herceg's grids do not size columns to what
 * they hold.
 */
export function columnWidth(column: Pick<VizColumn, "baseType" | "semanticType">): number {
  switch (column.baseType) {
    case "boolean":
      return 96;
    case "date":
      return 128;
    case "datetime":
      return 168;
    case "integer":
    case "float":
    case "decimal":
      return 120;
    default:
      return column.semanticType === "description" ? 320 : 180;
  }
}

/**
 * The most CSS pixels a number column is first given (`numberWidth`): a
 * number wider is cut in its cell, and its cell's title and its copy hold
 * it whole.
 */
export const NUMBER_WIDTH_MOST = 240;

/** A grid's cells and headings as widths are reckoned: the theme's text at its larger size. */
const CELL_FONT = `13px ${STATIC_FONT}`;
const HEADING_FONT = `600 13px ${STATIC_FONT}`;
/** A cell's padding, 8 pixels a side, and its rule. */
const CELL_ROOM = 17;
/** A heading's sort mark and its number beside its title ("▲2"). */
const SORT_ROOM = 24;
/** A group row's toggle and its gap at each level, as a 13-pixel font draws them (1em and 6 pixels). */
const TOGGLE_ROOM = 19;
/** A group row's count after its value, as wide as ten million: " (9999999)". */
const COUNT_ROOM = " (0000000)";

/**
 * The first width of a number column no one set a width for: its widest
 * value as the table writes it and its heading, at least `columnWidth`'s
 * and at most `NUMBER_WIDTH_MOST`. `values` are the rows the table opens
 * with. A column the rows are grouped by (at `level`, from 1) also fits
 * its group rows: their toggle, the value, and its count. Each different
 * shape of text is measured once (digits are drawn as wide as each other),
 * with Herceg's estimate of the theme's font, which errs wide.
 */
export function numberWidth(
  column: VizColumn,
  values: Iterable<number | string | null>,
  write: (value: number | string | null) => string,
  heading: string,
  level?: number,
  measure: MeasureText = estimateText,
): number {
  const shapes = new Set<string>();
  for (const value of values) shapes.add(write(value).replace(/[0-9]/g, "0"));
  let widest = measure(heading, HEADING_FONT) + SORT_ROOM;
  for (const shape of shapes) {
    widest = Math.max(widest, measure(shape, CELL_FONT));
    if (level !== undefined) {
      widest = Math.max(widest, measure(shape + COUNT_ROOM, CELL_FONT) + TOGGLE_ROOM * level);
    }
  }
  const fitted = Math.ceil(widest + CELL_ROOM);
  return Math.min(NUMBER_WIDTH_MOST, Math.max(columnWidth(column), fitted));
}

/**
 * Selecting rows in Novi's tables only copies them (Ctrl+C): a group's row
 * carries no checkbox, and is still selected by a click, Space, or Ctrl+A,
 * its description saying how many of its rows are selected.
 */
export const QUIET_GROUPS = { groupCheckboxes: false } as const;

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
 * A measure that is not totalled names its empty totals cell for
 * assistive technology (`GridDrawing.untotalled`, Herceg's `noTotalName`).
 *
 * Where the drawing groups its rows (`GridDrawing.groupBy`), the rows are
 * Herceg's groups of the view (`groupRows`): a group's row says its value
 * and how many rows it holds, and the totals' aggregates of its rows where
 * there is a totals row, under the same names, so a column shows both.
 */
export function gridModelOptions(
  drawing: GridDrawing,
  table: HercegTable,
  view: RowView<Schema> = rowView(table),
): GridModelOptions {
  const data = view;
  const untotalled = new Map(
    (drawing.untotalled ?? []).map(({ column, name }) => [column, name] as const),
  );
  const columns: GridColumn[] = drawing.columns.map((description) => {
    const noTotalName = untotalled.get(description.column);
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
      ...(noTotalName !== undefined ? { noTotalName } : {}),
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
    selection: QUIET_GROUPS,
  };
  const sums = new GridSums(drawing, table, data, Object.keys(drawing.totals ?? {}));
  options.fields = sums.fields;
  const { ops } = sums;
  if (Object.keys(ops).length)
    options.totals = sums.exact ? new ExactTotals(data, sums) : rowTotals(data, { ops });
  if (drawing.groupBy?.length) {
    const by = [...drawing.groupBy];
    options.groups = sums.exact ? new ExactGroups(data, by, sums) : groupRows(data, { by, ops });
  }
  return options;
}

/**
 * Whether a pivot of `table`'s rows makes more columns than Herceg's takes
 * (`PIVOT_LIMITS`): one for each value across, the missing one too, and
 * for a totals column, times its measures. Herceg refuses to make such a
 * pivot. `table` is either table of the result: both keep its values apart.
 */
export function pivotTooWide(
  drawing: Pick<PivotDrawing, "pivot" | "measures" | "totals">,
  table: HercegTable,
): boolean {
  const most =
    Math.floor(PIVOT_LIMITS.generatedColumns / drawing.measures.length) - (drawing.totals ? 1 : 0);
  if (table.length <= most) return false;
  const across = new Set<number | string | null>();
  for (let row = 0; row < table.length && across.size <= most; row++) {
    across.add(table.value(drawing.pivot, row));
  }
  return across.size > most;
}

/**
 * The options of a Herceg pivot grid model for a pivot drawing. A cell of
 * a measure that adds up is the sum of its rows' values, and totals add
 * the cells up; a cell of one kept apart (`PivotDrawing.apart`) is the one
 * value its rows hold (`only`), none, or several, written through the
 * measure's display: its value, its missing text, or the drawing's words
 * for several. A missing key of either grouping is a row or column of its
 * own, written as the rules write the empty group. `table` is
 * `toHercegTable(result)`. Throws where the rows make more columns than
 * the grid takes, which `PivotDrawing.held` is drawn for.
 */
export function pivotModelOptions(
  drawing: PivotDrawing,
  table: HercegTable,
): PivotGridModelOptions {
  const view = rowView(table);
  const aggregates = recordByName<{ title: string; width?: number }>();
  const apart = new Set((drawing.apart ?? []).map((entry) => entry.column));
  const sums = new GridSums(
    drawing,
    table,
    view,
    drawing.measures.map((measure) => measure.column).filter((name) => !apart.has(name)),
  );
  const { ops } = sums;
  for (const measure of drawing.measures) {
    if (apart.has(measure.column)) ops[measure.column] = only(measure.column);
    aggregates[measure.column] = {
      title: measure.title,
      ...(measure.width !== undefined ? { width: measure.width } : {}),
    };
  }
  const fields = [
    ...sums.fields,
    ...(drawing.apart ?? []).map((entry) => ({ match: entry.column, several: entry.several })),
  ];
  const pivot = sums.exact
    ? new ExactPivot(view, drawing, sums)
    : pivotRows(view, {
        rows: drawing.rows,
        pivot: drawing.pivot,
        ops,
        ...(drawing.totals ? { totals: true } : {}),
      });
  return {
    data: pivot,
    ...(drawing.rowsWidth !== undefined ? { rowColumn: { width: drawing.rowsWidth } } : {}),
    aggregates,
    fields,
    timeZone: drawing.timeZone,
    locale: drawing.locale,
  };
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
 * and the column's name. Undefined for a row no longer in the grid, and
 * for a group's row.
 */
export function gridCellClick(
  model: {
    readonly rowCount: number;
    row(rowIndex: number): { readonly kind: string };
    rowAt(rowIndex: number): number;
  },
  at: GridCellAt,
): CellClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  // A group's row stands for its groupings' values (`gridGroupClick`), no row of the result.
  if (model.row(at.rowIndex).kind !== "row") return undefined;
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

/**
 * A click on a group's row of a table drawing's grid, as a `RowClick` of
 * its groupings' values as the result holds them (a number carried as
 * digits as its digits), and which of its totals was clicked: a total of
 * the result's rows holding them, which are every one there is unless the
 * result was cut short. Undefined for a row that is not a group's.
 */
export function gridGroupClick(
  model: {
    readonly rowCount: number;
    readonly groups: { readonly by: readonly string[] } | null;
    row(rowIndex: number): { kind: "row" } | { kind: "group"; key: GroupKey };
  },
  at: GridCellAt,
  result: Pick<ResultSet, "columns" | "data" | "rowCount" | "truncated">,
): RowClick | undefined {
  if (at.rowIndex < 0 || at.rowIndex >= model.rowCount) return undefined;
  const row = model.row(at.rowIndex);
  if (row.kind !== "group") return undefined;
  const by = model.groups?.by ?? [];
  const values = recordByName<string | number | null>();
  const keys: [column: string, key: string | number | null][] = [];
  for (const [level, value] of row.key.entries()) {
    const name = by[level];
    if (name === undefined) continue;
    keys.push([name, value]);
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    // Herceg groups an exact number by the double standing for its digits.
    values[name] =
      typeof value === "number" && column !== undefined && carriedAsDigits(column)
        ? (exactColumn(result.data[index], result.rowCount).digits.get(value) ?? value)
        : value;
  }
  const total = columnNamed(result.columns, at.column)?.kind === "aggregation";
  if (!total) return { kind: "row", values };
  return {
    kind: "row",
    values,
    column: at.column,
    ...(result.truncated ? {} : { every: true as const }),
    rows: rowsHolding(result, keys),
  };
}
