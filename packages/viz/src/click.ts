import {
  binEnd,
  binRange,
  bucketEnd,
  type ClickedGrouping,
  type ClickedValue,
  type ColumnData,
  type ResultColumn,
  type ResultSet,
  startOf,
  valueAt,
} from "@novi/core";
import { type ChartMark, type ItemTarget, type ProvenanceGroup, referenceOf } from "herceg";
import { columnNamed, isNumber, isTemporal, type VizColumn } from "./columns.ts";
import type { Drawing, MarkInfo } from "./contracts.ts";
import { canonicalDigits, carriedAsDigits, compareDigits, digitsOf, exactColumn } from "./exact.ts";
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
 *
 * A number of several rows (a group's total, a pivot's) names its column
 * too, which `values` then need not hold: it is of rows holding `values`,
 * and of all of them where `every` says so. `rows` are those rows of the
 * result, where the grid has the whole of it: the click then says the
 * groups it counts, which a grid that reads on does not know.
 */
export interface RowClick {
  kind: "row";
  values: Readonly<Record<string, string | number | null>>;
  column?: string | undefined;
  every?: true | undefined;
  rows?: readonly number[] | undefined;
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
 * The values a click stands for, groupings first, then the measure clicked:
 * one row's value, or the groups a number of several rows is of. Empty when the click was on nothing that stands
 * for values (the plot, a legend, an "Other" slice, a brush over no
 * periods).
 *
 * | Click | Stands for |
 * | --- | --- |
 * | A chart's item | Its groupings (a range for a time bucket or a bin, the last of a chart's own bins closed at its end; null for the empty group), and its measure: one row's value, or the groups it counts (`of`) where it combines rows, or is drawn for more than its row's own group |
 * | A Sankey node | Nothing: no grouping says the flows in and out of it |
 * | A hexagon | Nothing: no range of its two numbers says the rows nearest its center |
 * | A table's cell | Its value, after its row's groupings in a summary |
 * | A cell of a row a grid holds (a table that reads on) | The same, from the values the grid held |
 * | A group's row | Its groupings' values, and the number clicked on it |
 * | A tile | The cell it shows, as a table's cell |
 * | A brush across a time axis | The range of the periods it touches |
 * | A pivot's cell | Its row's and column's groupings and its measure; a totals cell, its row's grouping and its measure |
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
  const { options, truncated } = context.drawing;
  return itemValues(target, mark, context.result, options.marks, truncated);
}

/**
 * What an item names by its groups alone, its rows unread: the groupings a
 * click on it says too, and its number as of groups not known. The click
 * only adds to these (the groupings all its rows share, the groups of the
 * number), so a page that takes these takes it; one that does not may take
 * it still. Empty where its rows alone say what it
 * stands for: no grouping of the mark's names it, or the mark reads its own
 * clicks.
 */
export function namedValues(
  target: { readonly kind: string },
  { result, drawing }: DrawingContext,
): ClickedValue[] {
  if (!isItem(target) || drawing.kind !== "chart" || target.markId === undefined) return [];
  const mark = drawing.marks[target.markId];
  if (mark === undefined || mark.click !== undefined) return [];
  const named = groupValues(target, mark, result);
  const measure = columnNamed(result.columns, clickedMeasure(target, mark, drawing.options.marks));
  return named.length === 0 || measure === undefined
    ? named
    : [...named, { column: measure.name, of: [] }];
}

/** How values of a mark's groupings are read as the columns' own. */
function groupingsOf(mark: MarkInfo, result: DrawingContext["result"]) {
  // A grouping's value as it is drawn: a time drawn by a coarser unit than
  // its column's is that whole period.
  const placeOf = <T extends string | number | boolean | null>(name: string, value: T) => {
    const unit = mark.drawnBy?.[name];
    return unit !== undefined && typeof value === "number"
      ? startOf(value, unit, result.timeZone)
      : value;
  };
  const drawnAs = (column: ResultColumn, place: string | number | boolean | null) => {
    const unit = mark.drawnBy?.[column.name];
    return fromValue(unit === undefined ? column : { ...column, unit }, place, result.timeZone);
  };
  // From a value of the mark's table, which holds it as a chart does.
  const standsFor = (column: ResultColumn, value: string | number | null) =>
    drawnAs(column, exactly(result, column, fromKey(placeOf(column.name, value))));
  return { placeOf, drawnAs, standsFor };
}

/** What Herceg says an item groups by, where it is one of its mark's groupings: each column once. */
function groupValues(
  target: ItemTarget,
  mark: MarkInfo,
  result: DrawingContext["result"],
): ClickedValue[] {
  const { standsFor } = groupingsOf(mark, result);
  const named = new Map<string, ClickedValue>();
  for (const group of target.provenance?.groups ?? []) {
    if (!mark.dimensions.includes(group.field) || named.has(group.field)) continue;
    const column = columnNamed(result.columns, group.field);
    const value =
      column &&
      ("value" in group
        ? standsFor(column, group.value)
        : fromGroup(group, column, result.timeZone));
    if (value) named.set(group.field, value);
  }
  return [...named.values()];
}

function itemValues(
  target: ItemTarget,
  mark: MarkInfo,
  result: DrawingContext["result"],
  marks: readonly ChartMark[],
  truncated: boolean,
): ClickedValue[] {
  const out = groupValues(target, mark, result);
  const seen = new Set(out.map(({ column }) => column));
  const add = (value: ClickedValue | undefined) => {
    if (value === undefined || seen.has(value.column)) return;
    seen.add(value.column);
    out.push(value);
  };
  const { placeOf, drawnAs, standsFor } = groupingsOf(mark, result);
  // A range stands for the entire bin even when only one row falls in it.
  const ranged = target.provenance?.groups.some(
    (group) => "from" in group && mark.dimensions.includes(group.field),
  );
  const positions = target.rows?.().positions;
  const row = positions?.length ? (positions.length === 1 ? positions[0] : undefined) : target.row;
  const at = positions?.length ? [...positions] : row === undefined ? [] : [row];
  const rows = resultRows(mark, at);
  // The mark's groupings that are the same in all its rows, as they are
  // drawn: of an item of one row, or one Herceg says no groups of. A row
  // the chart filled in is no row of the result: it stands for its groupings
  // alone, as the table holds them.
  if (!ranged && at.length > 0 && (row !== undefined || out.length === 0)) {
    for (const name of mark.dimensions) {
      const column = columnNamed(result.columns, name);
      if (!column) continue;
      const data = result.data[result.columns.indexOf(column)];
      if (rows?.length && data) {
        const places = rows.map((each) => placeOf(name, valueAt(data, each)));
        const [place = null] = places;
        if (places.every((each) => Object.is(each, place))) add(drawnAs(column, place));
        continue;
      }
      const places = at.map((each) => placeOf(name, readField(mark.table, name, each)));
      const [place = null] = places;
      if (places.every((each) => Object.is(each, place))) add(standsFor(column, place));
    }
  }
  if (!ranged && rows?.length === 1) {
    // One row of the result: every grouping of it, those not drawn too.
    result.columns.forEach((column, index) => {
      if (column.role !== "dimension" || seen.has(column.name)) return;
      const data = result.data[index];
      if (data) add(fromValue(column, valueAt(data, rows[0] ?? 0), result.timeZone));
    });
  }
  const measure = columnNamed(result.columns, clickedMeasure(target, mark, marks));
  if (measure === undefined || at.length === 0) return out;
  add(
    rows !== undefined
      ? numberOf(measure, rows, out, result, truncated)
      : row === undefined || ranged
        ? { column: measure.name, of: [] }
        : fromValue(
            measure,
            exactly(result, measure, fromKey(readField(mark.table, measure.name, row))),
            result.timeZone,
          ),
  );
  return out;
}

/**
 * The rows of the result some rows of a mark's table are drawn from, each
 * once: none for a row the chart filled in; undefined where the table does
 * not say (`MarkInfo`).
 */
function resultRows(mark: MarkInfo, at: readonly number[]): number[] | undefined {
  const rows = new Set<number>();
  for (const row of at) {
    if (mark.filled?.[row]) continue;
    const members = mark.members?.[row];
    if (members !== undefined) for (const member of members) rows.add(member);
    else if (hasOriginalRows(mark.table) || resultOf(mark.table) !== undefined) {
      const own = originalRow(mark.table, row);
      if (own >= 0) rows.add(own);
    } else return undefined;
  }
  return [...rows];
}

/** The most groups a click says one by one: a number of more says none of them. */
const MOST_GROUPS = 2000;

/**
 * The number an item shows of some rows of the result, beside what else the
 * click names: a row's value, and where `named` does not say by itself
 * which rows they are, the groups it counts (`ClickedValue`).
 */
function numberOf(
  measure: ResultColumn,
  rows: readonly number[],
  named: readonly ClickedValue[],
  result: DrawingContext["result"],
  truncated: boolean,
): ClickedValue | undefined {
  const values = result.data[result.columns.indexOf(measure)] ?? [];
  const groupings = result.columns.flatMap((column, index) => {
    const data = result.data[index];
    return column.role === "dimension" && data ? [{ column, data }] : [];
  });
  // Rows filled in hold no number: it is of none of the result's groups.
  if (rows.length === 0)
    return { column: measure.name, of: [], ...(truncated ? {} : { whole: true as const }) };
  const groupOf = (row: number): ClickedGrouping[] =>
    groupings.flatMap(({ column, data }) => {
      const value = fromValue(column, valueAt(data, row), result.timeZone);
      return "of" in value ? [] : [value as ClickedGrouping];
    });
  // Rows that are no groups are said by what they hold.
  const grouped = result.columns.some((column) => column.kind !== "raw");
  const [first = 0] = rows;
  const one =
    rows.length === 1 ? fromValue(measure, valueAt(values, first), result.timeZone) : undefined;
  const says = new Set(named.map((value) => JSON.stringify(value)));
  if (
    one !== undefined &&
    (!grouped || groupOf(first).every((value) => says.has(JSON.stringify(value))))
  )
    return one;
  const others = othersHolding(result, values, rows, named);
  const whole = !truncated && others.length === 0;
  if (!grouped && whole) return undefined;
  return {
    ...(one !== undefined && "value" in one ? one : { column: measure.name }),
    of:
      rows.length > MOST_GROUPS
        ? []
        : grouped
          ? // Two rows of one group are that group, once.
            [...new Map(rows.map(groupOf).map((one) => [JSON.stringify(one), one])).values()]
          : truncated
            ? []
            : ownNumbers(measure, values, rows, others, result.timeZone),
    ...(whole ? { whole: true as const } : {}),
  };
}

/**
 * What tells rows of no groups from the others that hold what a click
 * names: the numbers they hold, each once. None where one of the others
 * holds one of them too.
 */
function ownNumbers(
  measure: ResultColumn,
  values: ColumnData,
  rows: readonly number[],
  others: readonly number[],
  timeZone: string,
): ClickedGrouping[][] {
  const numbers = (of: readonly number[]) =>
    new Map(
      of.flatMap((row) => {
        const number = fromValue(measure, valueAt(values, row), timeZone);
        return "value" in number && number.value !== null
          ? [[number.value, { column: measure.name, value: number.value }] as const]
          : [];
      }),
    );
  const own = numbers(rows);
  return [...numbers(others).keys()].some((number) => own.has(number))
    ? []
    : [...own.values()].map((number) => [number]);
}

/**
 * The other rows of the result that hold what a click names, but for those
 * with no number, which a sum passes over as well.
 */
function othersHolding(
  result: DrawingContext["result"],
  values: ColumnData,
  rows: readonly number[],
  named: readonly ClickedValue[],
): number[] {
  const own = new Set(rows);
  const tests = named.flatMap((value) => {
    const index = result.columns.findIndex((column) => column.name === value.column);
    const column = result.columns[index];
    const data = result.data[index];
    return column && data ? [(row: number) => holds(value, column, valueAt(data, row))] : [];
  });
  const others: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    if (own.has(row) || valueAt(values, row) === null) continue;
    if (tests.every((test) => test(row))) others.push(row);
  }
  return others;
}

/** Whether a value of a column is the one a click names, or lies in its range. */
function holds(
  clicked: ClickedValue,
  column: ResultColumn,
  raw: string | number | boolean | null,
): boolean {
  if ("value" in clicked) {
    return (
      raw === clicked.value ||
      (typeof raw === "string" && isNumber(column) && resultValue(column, raw) === clicked.value)
    );
  }
  if (!("from" in clicked) || raw === null || typeof raw === "boolean") return false;
  const [at, from, to] = [digitsOf(raw), digitsOf(clicked.from), digitsOf(clicked.to)];
  if (at === undefined || from === undefined || to === undefined) return false;
  const end = compareDigits(at, to);
  return compareDigits(at, from) >= 0 && (end < 0 || (clicked.closed === true && end === 0));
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
  const held = result.columns.flatMap((column) => at(column.name) ?? []);
  const own = columnNamed(result.columns, click.column);
  if (click.column === undefined) return held;
  if (own === undefined) return [];
  const clicked = at(own.name);
  const summary = result.columns.some((column) => column.kind === "aggregation");
  const alone = result.columns.every(
    (column) => column.kind !== "breakout" || Object.hasOwn(click.values, column.name),
  );
  if (clicked !== undefined && (alone || !summary)) return withGroupings(result, own.name, at);
  // A number of several rows: rows that are no groups are said by what they hold.
  if (!summary) return held;
  const groupings = held.filter((value) => value.column !== own.name);
  if (click.rows !== undefined) {
    const number = numberOf(own, click.rows, groupings, result, !click.every);
    return number === undefined ? groupings : [...groupings, number];
  }
  return [
    ...groupings,
    {
      ...(clicked !== undefined && "value" in clicked ? clicked : { column: own.name }),
      // Every grouping named is one group, which the number is of; of fewer, which groups the
      // question kept is not known here.
      of: alone
        ? [
            groupings.filter(
              (value): value is ClickedGrouping =>
                !("of" in value) && columnNamed(result.columns, value.column)?.kind === "breakout",
            ),
          ]
        : [],
      ...(click.every ? { whole: true as const } : {}),
    },
  ];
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
 * The rows of a result holding some columns' values, each as a grid of the
 * result holds it: a number carried as digits by the double standing for
 * them (`exactColumn`: two neighbouring integers can round to one double,
 * so the digits' own would find both), a boolean by its label, a missing
 * value as null. None where the result has no such column.
 */
export function rowsHolding(
  result: Pick<ResultSet, "columns" | "data" | "rowCount">,
  keys: readonly (readonly [column: string, key: string | number | null])[],
): number[] {
  const tests: ((row: number) => boolean)[] = [];
  for (const [name, key] of keys) {
    const index = result.columns.findIndex((column) => column.name === name);
    const column = result.columns[index];
    const data = result.data[index];
    if (!column || !data) return [];
    const numbers = carriedAsDigits(column) ? exactColumn(data, result.rowCount).values : null;
    tests.push((row) => {
      if (numbers && typeof key === "number") return numbers[row] === key;
      const value = valueAt(data, row);
      return (typeof value === "boolean" ? (value ? TRUE_LABEL : FALSE_LABEL) : value) === key;
    });
  }
  const rows: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    if (tests.every((test) => test(row))) rows.push(row);
  }
  return rows;
}

/**
 * A pivot cell's values: the result row of its combination, read as a
 * table's cell is, where the cell is one row's; its two groupings where it
 * stands for several rows, and a totals cell its row's, with the groups the
 * number is of; the row's own cell, its row's grouping alone.
 */
function pivotValues(click: PivotCellClick, context: DrawingContext): ClickedValue[] {
  const { drawing, result } = context;
  if (drawing.kind !== "pivot") return [];
  const across = result.data[result.columns.findIndex(({ name }) => name === drawing.pivot)];
  const rows = result.data[result.columns.findIndex(({ name }) => name === drawing.rows)];
  if (!rows || !across) return [];
  const matching = rowsHolding(result, [
    [drawing.rows, click.rows],
    ...(click.pivot === undefined ? [] : ([[drawing.pivot, click.pivot]] as const)),
  ]);
  const [found] = matching;
  if (found === undefined) return [];
  const cell = click.pivot !== undefined && click.measure !== undefined;
  if (cell && matching.length === 1) {
    return cellValues({ kind: "cell", row: found, column: click.measure ?? "" }, context);
  }
  const values: ClickedValue[] = [];
  for (const [name, data] of [
    [drawing.rows, rows],
    ...(cell ? ([[drawing.pivot, across]] as const) : []),
  ] as const) {
    const column = columnNamed(result.columns, name);
    if (column) values.push(fromValue(column, valueAt(data, found), result.timeZone));
  }
  // A total, or a cell of several rows: its number says which rows it is of.
  const measure = columnNamed(result.columns, click.measure);
  const number = measure && numberOf(measure, matching, values, result, drawing.truncated);
  return number === undefined ? values : [...values, number];
}
