import {
  binEnd,
  binRange,
  bucketEnd,
  type ClickedValue,
  type ResultColumn,
  type ResultSet,
  startOf,
  valueAt,
} from "@novi/core";
import { type ChartMark, type ItemTarget, type ProvenanceGroup, referenceOf } from "herceg";
import { columnNamed, isNumber, isTemporal, type VizColumn } from "./columns.ts";
import type { Drawing, MarkInfo } from "./contracts.ts";
import { canonicalDigits, carriedAsDigits, exactColumn } from "./exact.ts";
import { hasOriginalRows, originalRow } from "./issues.ts";
import {
  FALSE_LABEL,
  type HercegTable,
  isEmptyKey,
  keyText,
  resultOf,
  TRUE_LABEL,
} from "./table.ts";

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

/** A click on a tile: it stands for the cell the tile shows (`TileDrawing.source`). */
export interface TileClick {
  kind: "tile";
}

/**
 * A brush across a chart's time axis (`ChartDrawing.brush`), from Herceg's
 * selection: its x range in epoch milliseconds.
 */
export interface BrushClick {
  kind: "brush";
  from: number;
  to: number;
}

/**
 * A click on a pivot table's cell, as Herceg's pivot grid names it: the
 * value of the rows grouping its row stands for, and for a cell of a value
 * column, the value of the grouping across and the measure it shows.
 * `pivot` is left out for a cell of a totals column, and `measure` for the
 * cell that names the row.
 */
export interface PivotCellClick {
  kind: "pivot-cell";
  rows: string | number | null;
  pivot?: string | number | null | undefined;
  measure?: string | undefined;
}

/**
 * A click on part of a self-drawn visualization (`ElementDrawing`): the
 * values its renderer says the part stands for.
 */
export interface ElementClick {
  kind: "element";
  values: readonly ClickedValue[];
}

/**
 * A click on a row a grid holds apart from the result: a row of a table
 * that reads on, or a group's row. `values` are the row's values of the
 * result's columns as the grid held them when it was clicked (a number, a
 * time's epoch milliseconds, a label, an exact number's digits), so what
 * arrives later changes nothing of the click. A cell's click names its
 * column; a group's row names none and stands for its groupings.
 */
export interface RowClick {
  kind: "row";
  values: Readonly<Record<string, string | number | null>>;
  column?: string | undefined;
}

/** Any click a drawing reports, by the kind of drawing it was on. */
export type VisualizationClick =
  | ChartClick
  | CellClick
  | RowClick
  | TileClick
  | BrushClick
  | PivotCellClick
  | ElementClick;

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
 * for values (the plot, a legend, an "Other" slice, a brush over no
 * periods).
 *
 * | Click | Stands for |
 * | --- | --- |
 * | A chart's item | Its groupings (a range for a time bucket or a bin, the last of a chart's own bins closed at its end; null for the empty group), and its measure where it is one row's |
 * | A Sankey node | Nothing: no grouping says the flows in and out of it |
 * | A table's cell | Its value, after its row's groupings in a summary |
 * | A cell of a row a grid holds (a table that reads on) | The same, from the values the grid held |
 * | A group's row | Its groupings' values |
 * | A tile | The cell it shows, as a table's cell |
 * | A brush across a time axis | The range of the periods it touches |
 * | A pivot's cell | Its row's and column's groupings and its measure; a totals cell, its row's grouping |
 * | A self-drawn part | What its renderer says, of the columns the result has |
 */
export function clickedValues(click: VisualizationClick, context: DrawingContext): ClickedValue[] {
  if ("kind" in click) {
    switch (click.kind) {
      case "cell":
        return cellValues(click, context);
      case "row":
        return rowValues(click, context);
      case "tile": {
        const source = context.drawing.kind === "tile" ? context.drawing.source : null;
        return source === null ? [] : cellValues({ kind: "cell", ...source }, context);
      }
      case "brush":
        return brushValues(click, context);
      case "pivot-cell":
        return pivotValues(click, context);
      case "element": {
        const names = new Set(context.result.columns.map((column) => column.name));
        return click.values.filter((value) => names.has(value.column));
      }
    }
  }
  const target = "target" in click ? click.target : undefined;
  if (!isItem(target) || context.drawing.kind !== "chart") return [];
  const mark = target.markId === undefined ? undefined : context.drawing.marks[target.markId];
  if (mark === undefined) return [];
  if (mark.click !== undefined) {
    const own = mark.click(target);
    if (own !== undefined) return own;
  }
  return itemValues(target, mark, context.result, context.drawing.options.marks);
}

function itemValues(
  target: ItemTarget,
  mark: MarkInfo,
  result: DrawingContext["result"],
  marks: readonly ChartMark[],
): ClickedValue[] {
  const out: ClickedValue[] = [];
  const seen = new Set<string>();
  const add = (value: ClickedValue | undefined) => {
    if (value === undefined || seen.has(value.column)) return;
    seen.add(value.column);
    out.push(value);
  };
  // A grouping's value as it is drawn: a time drawn by a coarser unit than
  // its column's is that whole period.
  const placeOf = (name: string, value: string | number | null) => {
    const unit = mark.drawnBy?.[name];
    return unit !== undefined && typeof value === "number"
      ? startOf(value, unit, result.timeZone)
      : value;
  };
  const standsFor = (column: ResultColumn, value: string | number | null) => {
    const unit = mark.drawnBy?.[column.name];
    return fromValue(
      unit === undefined ? column : { ...column, unit },
      exactly(result, column, fromKey(placeOf(column.name, value))),
      result.timeZone,
    );
  };
  // What Herceg says the item groups by, where it is one of the mark's groupings.
  for (const group of target.provenance?.groups ?? []) {
    if (!mark.dimensions.includes(group.field)) continue;
    const column = columnNamed(result.columns, group.field);
    if (column) {
      add(
        "value" in group
          ? standsFor(column, group.value)
          : fromGroup(group, column, result.timeZone),
      );
    }
  }
  // An item of one row: its groupings and the measure it shows, read from
  // the row. A row the chart filled in is no row of the result: it stands
  // for its groupings alone.
  // A range stands for the entire bin even when only one row falls in it.
  if (
    target.provenance?.groups.some(
      (group) => "from" in group && mark.dimensions.includes(group.field),
    )
  )
    return out;
  const positions = target.rows?.().positions;
  const row = positions?.length === 1 ? positions[0] : positions?.length ? undefined : target.row;
  if (row === undefined && positions?.length && !out.length) {
    // Some aggregate items give their rows without provenance groups.
    // Keep only dimensions common to all of them.
    for (const name of mark.dimensions) {
      const column = columnNamed(result.columns, name);
      const at = (row: number) => placeOf(name, readField(mark.table, name, row));
      const value = at(positions[0] ?? 0);
      if (column && positions.every((row) => Object.is(at(row), value))) {
        add(standsFor(column, value));
      }
    }
  }
  if (row !== undefined) {
    for (const name of mark.dimensions) {
      const column = columnNamed(result.columns, name);
      if (column) add(standsFor(column, readField(mark.table, name, row)));
    }
    const members = mark.members?.[row];
    if (mark.filled?.[row] || (members && members.length !== 1)) return out;
    // Only tables of actual rows have original positions. A synthetic
    // table (gathered slices, a stack with gaps) owns its dimensions.
    const at =
      members || hasOriginalRows(mark.table) || resultOf(mark.table) !== undefined
        ? (members?.[0] ?? originalRow(mark.table, row))
        : undefined;
    if (at !== undefined) {
      result.columns.forEach((column, index) => {
        if (column.role !== "dimension" || seen.has(column.name)) return;
        const data = result.data[index];
        if (data) add(fromValue(column, valueAt(data, at), result.timeZone));
      });
    }
    // Its number is the result's own: the table's is where it is drawn,
    // which an axis shared with another column's numbers may have moved.
    const measure = clickedMeasure(target, mark, marks);
    const column = columnNamed(result.columns, measure);
    if (column && measure !== undefined) {
      const data = result.data[result.columns.indexOf(column)];
      add(
        fromValue(
          column,
          at !== undefined && data
            ? valueAt(data, at)
            : exactly(result, column, fromKey(readField(mark.table, measure, row))),
          result.timeZone,
        ),
      );
    }
  }
  return out;
}

/**
 * The measure an item shows: the mark's only one, or for a mark of several
 * value fields, the one its series key names: the field itself, or a
 * pair's (`{ field, value }`, split by a series field).
 */
function clickedMeasure(
  target: ItemTarget,
  mark: MarkInfo,
  marks: readonly ChartMark[],
): string | undefined {
  if (mark.measures.length <= 1) return mark.measures[0];
  const named = (part: unknown): string | undefined => {
    if (typeof part === "string") return mark.measures.includes(part) ? part : undefined;
    if (part !== null && typeof part === "object" && "field" in part) {
      const { field } = part;
      return typeof field === "string" && mark.measures.includes(field) ? field : undefined;
    }
    return undefined;
  };
  // Herceg's keys read as references: a series' value field or pair, an item's parts.
  if (target.series !== undefined) {
    const measure = named(referenceOf("series", target.series, marks)?.series);
    if (measure !== undefined) return measure;
  }
  if (target.item !== undefined) {
    for (const part of referenceOf("item", target.item, marks)?.item ?? []) {
      const measure = named(part);
      if (measure !== undefined) return measure;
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

/**
 * A value a chart's table holds as the result holds it: a number of a
 * column carried as digits as its digits (the table holds a double that
 * stands for them, `exactColumn`); any other value as it is.
 */
function exactly(
  result: DrawingContext["result"],
  column: ResultColumn,
  value: string | number | boolean | null,
): string | number | boolean | null {
  if (typeof value !== "number" || !carriedAsDigits(column)) return value;
  const data = result.data[result.columns.indexOf(column)];
  const digits = exactColumn(data, result.rowCount).digits.get(value);
  if (digits !== undefined) return digits;
  return Number.isInteger(value) ? BigInt(value).toString() : String(value);
}

/**
 * A value of a chart's table as the result holds it, short of its column:
 * the empty group's key as null, a text from its key (`keyText`). Values
 * read from the result itself (a table's or a pivot's cell) are not keys.
 */
function fromKey<T extends string | number | boolean | null>(value: T): T | string | null {
  if (typeof value !== "string") return value;
  return isEmptyKey(value) ? null : keyText(value);
}

/**
 * A value as the result holds it: booleans back from their labels,
 * missing numbers as null, a number carried as digits as its digits.
 */
function resultValue(
  column: VizColumn,
  value: string | number | null,
): string | number | boolean | null {
  if (value === null) return null;
  if (
    typeof value === "string" &&
    isNumber(column) &&
    (carriedAsDigits(column) ||
      Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER ||
      column.baseType === "decimal")
  )
    return canonicalDigits(value) ?? value;
  // A number or time a chart drew as names (`withNames`) is keyed by its digits.
  if (typeof value === "string" && (isNumber(column) || isTemporal(column))) {
    const number = Number(value);
    return value.trim() !== "" && Number.isFinite(number) ? number : value;
  }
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
    return { column: column.name, from: value, to: bucketEnd(value, column.unit, timeZone) };
  }
  // An exact number a double cannot hold arrives as its digits, and keeps them.
  const digits =
    typeof raw === "string" && /^-?\d+(\.\d+)?$/.test(raw.trim()) ? raw.trim() : undefined;
  const start = digits ?? (typeof value === "number" ? value : undefined);
  if (start !== undefined && column.binning !== undefined) {
    const range = binRange(start, column.binning, column.baseType);
    return {
      column: column.name,
      from: range?.from ?? start,
      to: range?.to ?? binEnd(Number(start), column.binning),
    };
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
      return { column: column.name, from: group.from, to: binEnd(group.from, column.binning) };
    }
    // Herceg's last bin holds its end, the largest value.
    return {
      column: column.name,
      from: group.from,
      to: group.to,
      ...(group.closed === true ? { closed: true as const } : {}),
    };
  }
  return fromValue(column, fromKey(group.value), timeZone);
}

function cellValues(click: CellClick, context: DrawingContext): ClickedValue[] {
  const { result } = context;
  if (click.row < 0 || click.row >= result.rowCount) return [];
  return withGroupings(result, click.column, (name) => {
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    const data = result.data[index];
    if (!column || !data) return undefined;
    return fromValue(column, valueAt(data, click.row), result.timeZone);
  });
}

/** A row's click from the values the grid held: a cell's as `cellValues`, a group's its groupings. */
function rowValues(click: RowClick, context: DrawingContext): ClickedValue[] {
  const { result } = context;
  const at = (name: string): ClickedValue | undefined => {
    const column = result.columns.find((each) => each.name === name);
    if (!column || !Object.hasOwn(click.values, name)) return undefined;
    return fromValue(column, click.values[name] ?? null, result.timeZone);
  };
  if (click.column === undefined) {
    return result.columns.flatMap((column) => at(column.name) ?? []);
  }
  return withGroupings(result, click.column, at);
}

/** A cell's value read by `at`, after its row's groupings where the result is a summary. */
function withGroupings(
  result: DrawingContext["result"],
  name: string,
  at: (name: string) => ClickedValue | undefined,
): ClickedValue[] {
  const clicked = at(name);
  if (clicked === undefined) return [];
  const out: ClickedValue[] = [];
  // In a summary, the cell stands with its row's groupings.
  const grouped = result.columns.some((column) => column.kind === "aggregation");
  if (grouped) {
    for (const column of result.columns) {
      if (column.kind !== "breakout" || column.name === name) continue;
      const value = at(column.name);
      if (value) out.push(value);
    }
  }
  out.push(clicked);
  return out;
}

/**
 * A brush's range as the periods it touches: from the start of the first
 * period whose span meets it to the end of the last, read from the periods
 * the result holds (so weeks start where the result's do). A time column
 * that is not truncated takes the range as brushed.
 */
function brushValues(click: BrushClick, context: DrawingContext): ClickedValue[] {
  const { drawing, result } = context;
  if (drawing.kind !== "chart" || drawing.brush === undefined) return [];
  const index = result.columns.findIndex((column) => column.name === drawing.brush);
  const column = result.columns[index];
  const data = result.data[index];
  if (!column || !data) return [];
  const from = Math.min(click.from, click.to);
  const to = Math.max(click.from, click.to);
  if (column.unit === undefined) return [{ column: column.name, from, to }];
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < result.rowCount; row++) {
    const start = valueAt(data, row);
    if (typeof start !== "number") continue;
    if (start >= to || bucketEnd(start, column.unit, result.timeZone) <= from) continue;
    first = Math.min(first, start);
    last = Math.max(last, start);
  }
  if (!Number.isFinite(first)) return [];
  return [{ column: column.name, from: first, to: bucketEnd(last, column.unit, result.timeZone) }];
}

/**
 * A pivot cell's values: the result row of its combination, read as a
 * table's cell is, where the cell is one row's; its two groupings alone
 * where it stands for several rows, whose number is no one row's; a
 * totals cell or the row's own cell, its row's grouping alone.
 */
function pivotValues(click: PivotCellClick, context: DrawingContext): ClickedValue[] {
  const { drawing, result } = context;
  if (drawing.kind !== "pivot") return [];
  // Compare in the grid's coordinates. Two neighbouring integers can
  // round to the same double, so use the same ordered mapping as the
  // drawing and take the drill's value from the matching original row.
  const axis = (name: string) => {
    const index = result.columns.findIndex((column) => column.name === name);
    const data = result.data[index];
    const column = result.columns[index];
    if (!data || !column) return undefined;
    const numbers = carriedAsDigits(column) ? exactColumn(data, result.rowCount).values : null;
    return {
      data,
      matches(row: number, key: string | number | null) {
        if (numbers && typeof key === "number") return numbers[row] === key;
        const value = valueAt(data, row);
        return (typeof value === "boolean" ? (value ? TRUE_LABEL : FALSE_LABEL) : value) === key;
      },
    };
  };
  const rows = axis(drawing.rows);
  const across = axis(drawing.pivot);
  if (!rows || !across) return [];
  let found = -1;
  let matches = 0;
  for (let row = 0; row < result.rowCount; row++) {
    if (!rows.matches(row, click.rows)) continue;
    if (click.pivot !== undefined && !across.matches(row, click.pivot)) continue;
    if (found < 0) found = row;
    matches++;
  }
  if (found < 0) return [];
  if (click.pivot !== undefined && click.measure !== undefined) {
    if (matches === 1) {
      return cellValues({ kind: "cell", row: found, column: click.measure }, context);
    }
    const values: ClickedValue[] = [];
    for (const [name, data] of [
      [drawing.rows, rows.data],
      [drawing.pivot, across.data],
    ] as const) {
      const column = columnNamed(result.columns, name);
      if (column) values.push(fromValue(column, valueAt(data, found), result.timeZone));
    }
    return values;
  }
  const column = columnNamed(result.columns, drawing.rows);
  return column ? [fromValue(column, valueAt(rows.data, found), result.timeZone)] : [];
}
