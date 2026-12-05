import { addUnits, type ClickedValue, type ResultSet, valueAt } from "@novi/core";
import type { ItemTarget, ProvenanceGroup } from "herceg";
import { columnNamed, type VizColumn } from "./columns.ts";
import type { Drawing, MarkInfo } from "./contracts.ts";
import { FALSE_LABEL, type HercegTable, TRUE_LABEL } from "./table.ts";

/**
 * Reading clicks. A click on a chart's item (a bar, a line's point, a pie
 * slice) or on a table's cell becomes the values of the result's columns
 * that the item stands for: a value, or a range for a time bucket or a
 * bin. `@novi/query`'s `drills` turns those into the questions a click can
 * lead to.
 */

/** A click on a chart: Herceg's click event, of which only the target is read. */
export interface ChartClick {
  target?: { readonly kind: string } | undefined;
}

/** A click on a table's cell: the row's position in the result, and the column's name. */
export interface CellClick {
  kind: "cell";
  row: number;
  column: string;
}

/** What a click is read against: the result and what was drawn of it. */
export interface DrawingContext {
  result: Pick<ResultSet, "columns" | "data" | "rowCount" | "timeZone">;
  drawing: Drawing;
}

const isItem = (target: { readonly kind: string } | undefined): target is ItemTarget =>
  target?.kind === "item";

/**
 * The values a click stands for, groupings first, then the measure clicked
 * where it is one row's. Empty when the click was on nothing that stands
 * for values (the plot, a legend, an "Other" slice).
 */
export function clickedValues(
  click: ChartClick | CellClick,
  context: DrawingContext,
): ClickedValue[] {
  if ("kind" in click && click.kind === "cell") return cellValues(click, context);
  const target = "target" in click ? click.target : undefined;
  if (!isItem(target) || context.drawing.kind !== "chart") return [];
  const mark = target.markId === undefined ? undefined : context.drawing.marks[target.markId];
  if (mark === undefined) return [];
  if (mark.click !== undefined) {
    const own = mark.click(target);
    if (own !== undefined) return own;
  }
  return itemValues(target, mark, context.result);
}

function itemValues(
  target: ItemTarget,
  mark: MarkInfo,
  result: DrawingContext["result"],
): ClickedValue[] {
  const out: ClickedValue[] = [];
  const seen = new Set<string>();
  const add = (value: ClickedValue | undefined) => {
    if (value === undefined || seen.has(value.column)) return;
    seen.add(value.column);
    out.push(value);
  };
  // What Herceg says the item groups by, where it is one of the mark's groupings.
  for (const group of target.provenance?.groups ?? []) {
    if (!mark.dimensions.includes(group.field)) continue;
    const column = columnNamed(result.columns, group.field);
    if (column) add(fromGroup(group, column, result.timeZone));
  }
  // An item of one row: its groupings and the measure it shows, read from the row.
  const row = target.row ?? singleRow(target);
  if (row !== undefined) {
    for (const name of mark.dimensions) {
      const column = columnNamed(result.columns, name);
      if (column) add(fromValue(column, readField(mark.table, name, row), result.timeZone));
    }
    const measure = clickedMeasure(target, mark);
    const column = columnNamed(result.columns, measure);
    if (column && measure !== undefined)
      add(fromValue(column, readField(mark.table, measure, row), result.timeZone));
  }
  return out;
}

/** The row an aggregate item stands for, when it stands for exactly one. */
function singleRow(target: ItemTarget): number | undefined {
  if (target.rows === undefined) return undefined;
  const { positions } = target.rows();
  return positions.length === 1 ? positions[0] : undefined;
}

/**
 * The measure an item shows: the mark's only one, or for a mark of several
 * value fields, the one its series key names.
 */
function clickedMeasure(target: ItemTarget, mark: MarkInfo): string | undefined {
  if (mark.measures.length <= 1) return mark.measures[0];
  for (const key of [target.series, target.item]) {
    if (key === undefined) continue;
    try {
      const parts: unknown = JSON.parse(key);
      if (Array.isArray(parts)) {
        const named = parts.find(
          (part) => typeof part === "string" && mark.measures.includes(part),
        );
        if (typeof named === "string") return named;
      }
    } catch {
      // Not JSON: keys are opaque; fall through.
    }
  }
  return undefined;
}

function readField(table: HercegTable, field: string, row: number): string | number | null {
  try {
    const value = table.value(field, row);
    return typeof value === "number" && Number.isNaN(value) ? null : value;
  } catch {
    return null;
  }
}

/** A value as the result holds it: booleans back from their labels, missing numbers as null. */
function resultValue(
  column: VizColumn,
  value: string | number | null,
): string | number | boolean | null {
  if (value === null) return null;
  if (column.baseType === "boolean") {
    if (value === TRUE_LABEL) return true;
    if (value === FALSE_LABEL) return false;
  }
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  return value;
}

/** A value of a column, as a range where the column is a time bucket or a bin. */
export function fromValue(
  column: VizColumn,
  raw: string | number | boolean | null,
  timeZone: string,
): ClickedValue {
  const value = typeof raw === "boolean" ? raw : resultValue(column, raw);
  if (typeof value === "number" && column.unit !== undefined) {
    return { column: column.name, from: value, to: addUnits(value, 1, column.unit, timeZone) };
  }
  if (typeof value === "number" && column.binning !== undefined) {
    return { column: column.name, from: value, to: value + column.binning.width };
  }
  return { column: column.name, value };
}

function fromGroup(
  group: ProvenanceGroup,
  column: VizColumn,
  timeZone: string,
): ClickedValue | undefined {
  if ("from" in group) {
    // An interval Herceg binned: the column's own bin where it was binned before.
    if (column.binning !== undefined) {
      return { column: column.name, from: group.from, to: group.from + column.binning.width };
    }
    return { column: column.name, from: group.from, to: group.to };
  }
  return fromValue(column, group.value, timeZone);
}

function cellValues(click: CellClick, context: DrawingContext): ClickedValue[] {
  const { result } = context;
  if (click.row < 0 || click.row >= result.rowCount) return [];
  const out: ClickedValue[] = [];
  const at = (name: string): ClickedValue | undefined => {
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    const data = result.data[index];
    if (!column || !data) return undefined;
    return fromValue(column, valueAt(data, click.row), result.timeZone);
  };
  const clicked = at(click.column);
  if (clicked === undefined) return [];
  // In a summary, the cell stands with its row's groupings.
  const grouped = result.columns.some((column) => column.kind === "aggregation");
  if (grouped) {
    for (const column of result.columns) {
      if (column.kind !== "breakout" || column.name === click.column) continue;
      const value = at(column.name);
      if (value) out.push(value);
    }
  }
  out.push(clicked);
  return out;
}
