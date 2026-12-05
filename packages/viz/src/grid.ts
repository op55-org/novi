import { type GroupAggregate, rowTotals, rowView, sum } from "herceg";
import { barCell, type GridColumn, type GridModelOptions } from "herceg/grid/model";
import type { PivotGridModelOptions } from "herceg/grid/pivot";
import { pivotRows } from "herceg/pivot";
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
  /** Draws a bar behind each number, from 0 within the column's values. */
  bar: boolean;
  /** Colors each cell by the thresholds and mappings of the column's display. */
  colored: boolean;
}

/**
 * The options of a Herceg grid model for a table drawing over a result's
 * table: its view of the rows, its columns, field rules, and totals. The
 * caller owns the view (to sort and filter) and makes the model with
 * `createGridModel` from `herceg/grid/model`.
 */
export function gridModelOptions(drawing: GridDrawing, table: HercegTable): GridModelOptions {
  const data = rowView(table);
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
  };
  if (drawing.totals !== null && Object.keys(drawing.totals).length > 0) {
    const ops: Record<string, GroupAggregate> = {};
    for (const name of Object.keys(drawing.totals)) ops[name] = sum(name);
    options.totals = rowTotals(data, { ops });
  }
  return options;
}

/**
 * The options of a Herceg pivot grid model for a pivot drawing. Each cell
 * of the crosstab holds one row of the result (one row per pair of
 * groupings), so cells are sums of one value; totals add the cells up,
 * which is right for the measures a pivot offers totals of.
 */
export function pivotModelOptions(
  drawing: PivotDrawing,
  table: HercegTable,
): PivotGridModelOptions {
  const ops: Record<string, GroupAggregate> = {};
  const aggregates: Record<string, { title: string }> = {};
  for (const measure of drawing.measures) {
    ops[measure.column] = sum(measure.column);
    aggregates[measure.column] = { title: measure.title };
  }
  const pivot = pivotRows(rowView(table), {
    rows: drawing.rows,
    pivot: drawing.pivot,
    ops,
    ...(drawing.totals ? { totals: true } : {}),
  });
  return {
    data: pivot,
    aggregates,
    fields: drawing.fields,
    timeZone: drawing.timeZone,
    locale: drawing.locale,
  };
}
