import { type ColumnData, isNoviError, type ResultSet, valueAt } from "@novi/core";
import type { ChartConfig } from "herceg";
import {
  chartToSVG,
  columnNamed,
  type Drawing,
  type HercegTable,
  isAdditive,
} from "../src/index.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import {
  axisScale,
  beyond,
  type DrawingRead,
  overlapDepth,
  PRECISION,
  ROUNDING,
  readDrawing,
} from "./drawn.ts";

/**
 * Accounting for every row. A drawing shows each row of its result, or
 * says in its issues how many it does not and why. What a chart shows is
 * read from the marks it hands Herceg, by Herceg's documented rules of
 * what each mark places (its guides: "Marks", "Hierarchy and flow",
 * "Statistical charts", "Financial charts", "Maps"), not from the
 * visualization's own account of itself.
 */

/** The rows a drawing shows, and those its issues say it leaves out. */
export interface Account {
  rows: number;
  /**
   * By each mark that stands for rows (or the drawing, for grids and
   * tiles): the rows it shows, and those the issues about it count as left
   * out.
   */
  shown: { mark: string; rows: number; left: number }[];
}

type Spec = Record<string, unknown>;

const specOf = (mark: unknown): Spec | undefined => {
  if (mark === null || typeof mark !== "object" || !("spec" in mark)) return undefined;
  const spec = (mark as { spec: unknown }).spec;
  return spec !== null && typeof spec === "object" ? (spec as Spec) : undefined;
};

const fieldOf = (spec: Spec, key: string): string | undefined => {
  const value = spec[key];
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && "field" in value) {
    const field = (value as { field: unknown }).field;
    return typeof field === "string" ? field : undefined;
  }
  return undefined;
};

const fieldsOf = (spec: Spec, key: string): string[] => {
  const value = spec[key];
  if (Array.isArray(value))
    return value.filter((entry): entry is string => typeof entry === "string");
  const one = fieldOf(spec, key);
  return one === undefined ? [] : [one];
};

/** The fields a mark reads, by its spec. */
function fieldsRead(spec: Spec): Set<string> {
  const keys = [
    "x",
    "y",
    "series",
    "category",
    "value",
    "path",
    "source",
    "target",
    "size",
    "latitude",
    "longitude",
    "open",
    "high",
    "low",
    "close",
    "color",
    "weight",
  ];
  const read = new Set(keys.flatMap((key) => fieldsOf(spec, key)));
  const encode = spec.encode;
  if (encode !== null && typeof encode === "object" && "color" in encode) {
    const color = fieldOf(encode as Spec, "color");
    if (color !== undefined) read.add(color);
  }
  return read;
}

/** Whether a row has a place along a field: a category's value, or a finite number. */
function placed(table: HercegTable, field: string, row: number, log = false): boolean {
  if (table.kind(field) === "category") return (table.categories(field).codes[row] ?? -1) >= 0;
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isFinite(value) && (!log || value > 0);
}

/** A measure's value: none is a gap (shown), an infinite one is not drawn. */
function gapOrFinite(table: HercegTable, field: string, row: number): boolean {
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isNaN(value) || Number.isFinite(value);
}

function amount(table: HercegTable, field: string, row: number, positive = false): boolean {
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isFinite(value) && (positive ? value > 0 : value >= 0);
}

/** Rows a later row replaces at the same place (radar spokes, heatmap cells keep the last). */
function replaced(table: HercegTable, fields: readonly string[], shown: boolean[]): void {
  const last = new Map<string, number>();
  for (let row = 0; row < table.length; row++) {
    if (!shown[row]) continue;
    const key = JSON.stringify(fields.map((field) => table.value(field, row)));
    const before = last.get(key);
    if (before !== undefined) shown[before] = false;
    last.set(key, row);
  }
}

/** Flows Herceg leaves out of a Sankey diagram: those that would close a cycle, in row order. */
function cycles(table: HercegTable, source: string, target: string, shown: boolean[]): void {
  const next = new Map<string, Set<string>>();
  const reaches = (from: string, to: string): boolean => {
    const queue = [from];
    const seen = new Set(queue);
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      if (node === to) return true;
      for (const after of next.get(node) ?? []) {
        if (!seen.has(after)) {
          seen.add(after);
          queue.push(after);
        }
      }
    }
    return false;
  };
  for (let row = 0; row < table.length; row++) {
    if (!shown[row]) continue;
    const a = String(table.value(source, row));
    const b = String(table.value(target, row));
    if (a === b || reaches(b, a)) {
      shown[row] = false;
      continue;
    }
    const ends = next.get(a) ?? new Set<string>();
    ends.add(b);
    next.set(a, ends);
  }
}

/**
 * The rows of a mark's table Herceg draws, by the mark's type. Throws for
 * a mark these rules do not cover, so a visualization using a new one
 * teaches this test what it draws.
 */
export function rowsShown(spec: Spec, table: HercegTable, options: ChartConfig): number {
  return shownRows(spec, table, options).filter(Boolean).length;
}

/** Which rows of a mark's table Herceg draws (see `rowsShown`). */
export function shownRows(spec: Spec, table: HercegTable, options: ChartConfig): boolean[] {
  const type = spec.type;
  const shown = Array.from({ length: table.length }, () => true);
  const each = (test: (row: number) => boolean) => {
    for (let row = 0; row < table.length; row++) if (shown[row] && !test(row)) shown[row] = false;
  };
  const logX = options.x !== undefined && "type" in options.x && options.x.type === "log";
  const logY = options.y !== undefined && "type" in options.y && options.y.type === "log";
  switch (type) {
    case "line":
    case "area":
    case "bar": {
      // Positions along one axis, values (a gap where missing) along the other.
      const alongY = spec.orient === "y";
      const position = fieldOf(spec, alongY ? "y" : "x");
      const values = fieldsOf(spec, alongY ? "x" : "y");
      const series = fieldOf(spec, "series");
      each((row) => position === undefined || placed(table, position, row));
      if (series !== undefined) each((row) => placed(table, series, row));
      for (const value of values) {
        each((row) => gapOrFinite(table, value, row));
        if (alongY ? logX : logY) {
          each((row) => {
            const number = table.numbers(value)[row] ?? Number.NaN;
            return Number.isNaN(number) || number > 0;
          });
        }
      }
      break;
    }
    case "point": {
      // Points missing an encoded value are not drawn.
      for (const [key, log] of [
        ["x", logX],
        ["y", logY],
      ] as const) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row, log));
      }
      const size = fieldOf(spec, "size");
      if (size !== undefined) each((row) => amount(table, size, row));
      const series = fieldOf(spec, "series");
      if (series !== undefined) each((row) => placed(table, series, row));
      break;
    }
    case "geopoint": {
      for (const key of ["latitude", "longitude"]) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row));
      }
      const size = fieldOf(spec, "size");
      if (size !== undefined) each((row) => amount(table, size, row));
      const series = fieldOf(spec, "series");
      if (series !== undefined) each((row) => placed(table, series, row));
      break;
    }
    case "pie":
    case "funnel": {
      // Negative and missing amounts count as nothing.
      const category = fieldOf(spec, "category");
      const value = fieldOf(spec, "value");
      if (category !== undefined) each((row) => placed(table, category, row));
      if (value !== undefined) each((row) => amount(table, value, row));
      break;
    }
    case "treemap":
    case "sunburst": {
      // A row ends at its first missing level and counts at the node there;
      // a missing amount is no leaf.
      const value = fieldOf(spec, "value");
      if (value !== undefined) each((row) => amount(table, value, row));
      break;
    }
    case "sankey": {
      const source = fieldOf(spec, "source");
      const target = fieldOf(spec, "target");
      const value = fieldOf(spec, "value");
      if (source === undefined || target === undefined) break;
      each((row) => placed(table, source, row) && placed(table, target, row));
      if (value !== undefined) each((row) => amount(table, value, row, true));
      cycles(table, source, target, shown);
      break;
    }
    case "histogram": {
      const x = fieldOf(spec, "x");
      const weight = fieldOf(spec, "weight");
      if (x !== undefined) each((row) => placed(table, x, row));
      if (weight !== undefined) each((row) => amount(table, weight, row));
      break;
    }
    case "boxplot": {
      const x = fieldOf(spec, "x");
      const y = fieldOf(spec, "y");
      if (x !== undefined) each((row) => placed(table, x, row));
      if (y !== undefined) each((row) => placed(table, y, row));
      break;
    }
    case "heatmap": {
      const x = fieldOf(spec, "x");
      const y = fieldOf(spec, "y");
      const color = fieldOf(spec, "color");
      if (x === undefined || y === undefined) break;
      each((row) => placed(table, x, row) && placed(table, y, row));
      if (color !== undefined) each((row) => gapOrFinite(table, color, row));
      // Rows in one cell combine by the last.
      if (spec.reduce === undefined || spec.reduce === "last") replaced(table, [x, y], shown);
      break;
    }
    case "radar": {
      const category = fieldOf(spec, "category");
      const value = fieldOf(spec, "value");
      const series = fieldOf(spec, "series");
      if (category === undefined) break;
      each((row) => placed(table, category, row));
      if (series !== undefined) each((row) => placed(table, series, row));
      if (value !== undefined) each((row) => gapOrFinite(table, value, row));
      // A later row replaces an earlier one for the same series and spoke.
      replaced(table, series === undefined ? [category] : [category, series], shown);
      break;
    }
    case "candlestick": {
      for (const key of ["x", "open", "high", "low", "close"]) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row));
      }
      break;
    }
    case "gauge":
      // A dial shows its one value, or that it has none.
      return shown.map((_, row) => row === 0);
    default:
      throw new Error(`The accounting test does not know what a "${String(type)}" mark draws.`);
  }
  return shown;
}

/** How many rows share their values of `groupings` with another row. */
function rowsSharingCells(result: ResultSet, groupings: readonly string[]): number {
  const data = groupings.map(
    (name) => result.data[result.columns.findIndex((column) => column.name === name)],
  );
  const cells = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const key = JSON.stringify(data.map((column) => (column ? valueAt(column, row) : null)));
    cells.set(key, (cells.get(key) ?? 0) + 1);
  }
  let shared = 0;
  for (const count of cells.values()) if (count > 1) shared += count;
  return shared;
}

/** What a drawing shows of its result's rows, and what its issues say it leaves out. */
export function account(drawing: Drawing, result: ResultSet): Account {
  // Rows drawn as zero, or cut off at an end a person set, are drawn.
  const issues = (drawing.issues ?? []).filter(
    (issue) => issue.reason !== "shown-as-zero" && issue.reason !== "cut-off",
  );
  const left = issues.reduce((sum, issue) => sum + issue.rows, 0);
  const rows = result.rowCount;
  switch (drawing.kind) {
    case "grid":
      // Every row is a row of the grid.
      return { rows, shown: [{ mark: "grid", rows, left }] };
    case "pivot": {
      // Every row is in a cell (a missing key is a row or column of its
      // own). A cell shows the sum of its rows' values of a measure that
      // adds up; of one that does not, only a cell of one row shows its
      // value, and the rows sharing a cell are not shown.
      const shared = rowsSharingCells(result, [drawing.rows, drawing.pivot]);
      return {
        rows,
        shown: drawing.measures.map(({ column }) => {
          const found = columnNamed(result.columns, column);
          const own = issues
            .filter(
              (issue) =>
                issue.column === column || !drawing.measures.some((m) => m.column === issue.column),
            )
            .reduce((sum, issue) => sum + issue.rows, 0);
          const adds = found !== undefined && isAdditive(found);
          return { mark: `pivot of ${column}`, rows: adds ? rows : rows - shared, left: own };
        }),
      };
    }
    case "element":
      // A self-drawn visualization counts for itself.
      return { rows, shown: [{ mark: "element", rows: rows - left, left }] };
    case "tile": {
      const { tile } = drawing;
      if (tile.type === "trend" && tile.sparkline !== null) {
        const line = tile.sparkline.marks.find((mark) => specOf(mark)?.type === "line");
        const spec = specOf(line);
        const table = line !== undefined && "table" in line ? (line.table as HercegTable) : null;
        if (spec && table) {
          const shown = rowsShown(spec, table, tile.sparkline);
          return { rows, shown: [{ mark: "sparkline", rows: shown, left }] };
        }
      }
      return { rows, shown: [{ mark: "tile", rows: drawing.source === null ? 0 : 1, left }] };
    }
    case "chart": {
      const shown: Account["shown"] = [];
      const marks = drawing.options.marks.flatMap((mark) => {
        const spec = specOf(mark);
        const id = typeof spec?.id === "string" ? spec.id : undefined;
        const info = id === undefined ? undefined : drawing.marks[id];
        return spec && id && info ? [{ spec, id, info, reads: fieldsRead(spec) }] : [];
      });
      for (const { spec, id, info, reads } of marks) {
        // An issue is about the marks reading its column (a combo's measure
        // is one mark's), or about every mark where none reads it.
        const own = issues
          .filter(
            (issue) =>
              reads.has(issue.column) || !marks.some((other) => other.reads.has(issue.column)),
          )
          .reduce((sum, issue) => sum + issue.rows, 0);
        const gathered = gatheredAmounts(spec, info.table, result);
        if (gathered !== undefined) {
          // A slice gathering several stands for their rows: what it and
          // the other slices draw must add up to the amounts of the rows
          // not left out.
          shown.push({
            mark: id,
            rows: gathered.drawn === gathered.rows ? rows - own : -1,
            left: own,
          });
          continue;
        }
        // Rows the chart filled in are no rows of the result: never shown.
        const drawn = shownRows(spec, info.table, drawing.options).filter(
          (shownRow, row) => shownRow && !info.filled?.[row],
        ).length;
        shown.push({ mark: id, rows: drawn, left: own });
      }
      return { rows, shown };
    }
  }
}

/**
 * For a pie with an "Other" slice: the sum it draws, and the sum of the
 * result's amounts it can draw (finite, zero or more), to the cent.
 */
function gatheredAmounts(
  spec: Spec,
  table: HercegTable,
  result: ResultSet,
): { drawn: number; rows: number } | undefined {
  const category = fieldOf(spec, "category");
  const value = fieldOf(spec, "value");
  if (spec.type !== "pie" || category === undefined || value === undefined) return undefined;
  if (!table.categories(category).dictionary.includes(OTHER)) return undefined;
  let drawn = 0;
  for (let row = 0; row < table.length; row++) {
    if (amount(table, value, row)) drawn += table.numbers(value)[row] ?? 0;
  }
  const index = result.columns.findIndex((column) => column.name === value);
  const data = result.data[index];
  let rows = 0;
  for (let row = 0; data && row < result.rowCount; row++) {
    const own = valueAt(data, row);
    if (typeof own === "number" && Number.isFinite(own) && own >= 0) rows += own;
  }
  return { drawn: Math.round(drawn * 100), rows: Math.round(rows * 100) };
}

/** The text a person reads in what a drawing renders: an SVG's texts, or the rendering as it is. */
export function readText(rendered: string): string {
  if (!rendered.startsWith("<svg")) return rendered;
  return [...rendered.matchAll(/<(text|desc|title|tspan)[^>]*>([^<]*)</g)]
    .map((match) => match[2] ?? "")
    .join("\n");
}

/** The character that begins the keys of the empty group and the "Other" slice: never text a person reads. */
export const PRIVATE_KEY = //;

// Results with missing, negative, and zero values: what the accounting runs over.

function copyData(data: ColumnData): ColumnData {
  return Array.isArray(data)
    ? (data.slice() as ColumnData)
    : { codes: [...data.codes], dictionary: [...data.dictionary] };
}

function withData(result: ResultSet, change: (data: ColumnData[]) => ColumnData[]): ResultSet {
  return {
    ...result,
    runId: `${result.runId}-${Math.random().toString(36).slice(2)}`,
    data: change(result.data.map(copyData)),
  };
}

function setMissing(data: ColumnData, row: number): void {
  if (Array.isArray(data)) (data as unknown[])[row] = null;
  else (data.codes as number[])[row] = -1;
}

/** A result's rows cut to the first `count`. */
export function firstRows(result: ResultSet, count: number): ResultSet {
  const rows = Math.min(count, result.rowCount);
  return {
    ...withData(result, (data) =>
      data.map((column) =>
        Array.isArray(column)
          ? (column.slice(0, rows) as ColumnData)
          : { codes: column.codes.slice(0, rows), dictionary: column.dictionary },
      ),
    ),
    rowCount: rows,
  };
}

/**
 * Results made from one a visualization fits: missing values in each
 * column in turn, every value of each column missing, a single row, and
 * infinite, negative, and zero values in each number column.
 */
export function variants(result: ResultSet): { name: string; result: ResultSet }[] {
  const out: { name: string; result: ResultSet }[] = [{ name: "as it is", result }];
  const rows = result.rowCount;
  const some = [...new Set([0, Math.floor(rows / 2)])].filter((row) => row < rows);
  result.columns.forEach((column, index) => {
    out.push({
      name: `${column.name} missing in some rows`,
      result: withData(result, (data) => {
        const own = data[index];
        if (own) for (const row of some) setMissing(own, row);
        return data;
      }),
    });
    out.push({
      name: `${column.name} missing in every row`,
      result: withData(result, (data) => {
        const own = data[index];
        if (own) for (let row = 0; row < rows; row++) setMissing(own, row);
        return data;
      }),
    });
    if (column.encoding === "f64" && rows >= 1) {
      out.push({
        name: `${column.name} infinite`,
        result: withData(result, (data) => {
          const own = data[index];
          if (Array.isArray(own)) (own as (number | null)[])[rows - 1] = Number.POSITIVE_INFINITY;
          return data;
        }),
      });
      out.push({
        name: `${column.name} negative and zero`,
        result: withData(result, (data) => {
          const own = data[index];
          if (Array.isArray(own)) {
            const values = own as (number | null)[];
            values[0] = -Math.abs(values[0] ?? 1) || -1;
            if (rows > 1) values[rows - 1] = 0;
          }
          return data;
        }),
      });
    }
  });
  out.push({ name: "a single row", result: firstRows(result, 1) });
  return out;
}

/** Draws as `draw` does, and gives undefined where the visualization says it cannot draw this way. */
export async function drawnOrUnsupported<T>(draw: () => Promise<T>): Promise<T | undefined> {
  try {
    return await draw();
  } catch (error) {
    if (isNoviError(error) && error.code === "unsupported") return undefined;
    throw error;
  }
}

// What the drawing itself shows: Herceg's SVG compared with the result.

/** The size drawings are read at. */
const SIZE = { width: 640, height: 360 };

/** Pixels two bars may share where Herceg's rounding lays them side by side. */
const TOUCHING = 1;

/**
 * What is wrong with what a drawing shows, read from the SVG Herceg draws
 * of it (`drawn.ts`), compared with its result and its issues. Charts only;
 * for each data mark, by its kind:
 *
 * | Mark | Checked |
 * | --- | --- |
 * | Bars, a histogram's bins | One box for each value the rows hand it (none for zero); no box over another; none past the plot unless counted as cut off; where the measures add up, the boxes stand for their sum, read along the value axis by its ticks |
 * | Lines | No line runs back along its axis (rows over each other); no point past the plot unless counted as cut off |
 * | Pies | One slice for each part with an amount; each slice's angle its share of the whole |
 * | Points | One point for each row drawn, inside the plot |
 *
 * And for every chart: each issue is said in its text alternative in the
 * notice's words, and a result cut short says so there. Other marks are
 * accounted for by `account` alone.
 */
export function drawnFaults(drawing: Drawing, result: ResultSet): string[] {
  if (drawing.kind !== "chart") return [];
  const read = readDrawing(chartToSVG(drawing, SIZE));
  const faults: string[] = [];
  for (const issue of drawing.issues ?? []) {
    if (!read.description.includes(issue.message)) {
      faults.push(`its text alternative does not say "${issue.message}"`);
    }
  }
  if (result.truncated && !read.description.includes("Showing the first")) {
    faults.push("its text alternative does not say the result was cut short");
  }
  const cutOff = (drawing.issues ?? [])
    .filter((issue) => issue.reason === "cut-off")
    .reduce((sum, issue) => sum + issue.rows, 0);
  const marks = drawing.options.marks.flatMap((mark) => {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    const info = id === undefined ? undefined : drawing.marks[id];
    return spec && info ? [{ spec, info }] : [];
  });
  const types = new Set(marks.map(({ spec }) => String(spec.type)));
  if ([...types].every((type) => type === "bar" || type === "histogram") && types.size > 0) {
    faults.push(...barFaults(read, marks, drawing.options, result, cutOff));
  }
  if (types.has("line")) faults.push(...lineFaults(read, marks, cutOff));
  if (types.size === 1 && types.has("pie")) faults.push(...pieFaults(read, marks, drawing.options));
  if (types.size === 1 && types.has("point")) {
    faults.push(...pointFaults(read, marks, drawing.options));
  }
  return faults;
}

type DataMark = { spec: Spec; info: { table: HercegTable; measures: readonly string[] } };

function barFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  cutOff: number,
): string[] {
  const faults: string[] = [];
  const boxes = read.boxes.filter((box) => box.x1 - box.x0 > 0.05 && box.y1 - box.y0 > 0.05);
  for (const [index, box] of boxes.entries()) {
    for (const other of boxes.slice(index + 1)) {
      const thinner = Math.min(
        box.x1 - box.x0,
        box.y1 - box.y0,
        other.x1 - other.x0,
        other.y1 - other.y0,
      );
      // Bars side by side meet within rounding: up to a pixel, and for bars
      // under two pixels thick, the tenth of one Herceg writes.
      if (overlapDepth(box, other) > Math.max(PRECISION, Math.min(TOUCHING, thinner / 2)) + 1e-6) {
        faults.push("two bars are drawn over each other");
        return faults;
      }
    }
  }
  const past = boxes.filter((box) => beyond(box, box.plot) > 0).length;
  if (past > 0 && cutOff === 0)
    faults.push(`${past} bars pass the plot's edge, and no issue says so`);
  // Along which axis bars stand: a horizontal bar's length is along x.
  const horizontal = marks.some(({ spec }) => spec.orient === "y");
  const scale = axisScale(read, horizontal ? "x" : "y");
  if (scale === undefined || past > 0) return faults;
  const length = (box: (typeof boxes)[number]) =>
    (horizontal ? box.x1 - box.x0 : box.y1 - box.y0) * scale;
  const unit = ROUNDING * scale;
  // What the rows hand the bars: each value of each measure, of rows drawn.
  const values: number[] = [];
  let binned = true;
  for (const { spec, info } of marks) {
    if (spec.type === "histogram") {
      const weight = fieldOf(spec, "weight");
      const x = fieldOf(spec, "x");
      if (weight === undefined || x === undefined) {
        binned = false;
        continue;
      }
      // Herceg bins each row by its value, `start + i * step <= value <
      // start + (i + 1) * step`: a bin is one bar of its rows' weights.
      const step = spec.bins !== null && typeof spec.bins === "object" ? spec.bins : undefined;
      const width = step && "step" in step && typeof step.step === "number" ? step.step : 0;
      const start = step && "start" in step && typeof step.start === "number" ? step.start : 0;
      const bins = new Map<number, number>();
      const shown = shownRows(spec, info.table, options);
      const at = info.table.numbers(x);
      const weights = info.table.numbers(weight);
      shown.forEach((drawn, row) => {
        if (!drawn) return;
        const value = at[row] ?? Number.NaN;
        const bin = width > 0 ? Math.floor((value - start) / width) : value;
        bins.set(bin, (bins.get(bin) ?? 0) + (weights[row] ?? 0));
      });
      values.push(...bins.values());
      continue;
    }
    const shown = shownRows(spec, info.table, options);
    for (const field of fieldsOf(spec, horizontal ? "x" : "y")) {
      const own = info.table.numbers(field);
      shown.forEach((drawn, row) => {
        const value = own[row] ?? Number.NaN;
        if (drawn && Number.isFinite(value)) values.push(Math.abs(value));
      });
    }
  }
  if (!binned) return faults;
  const normalized = marks.some(({ spec }) => spec.stack === "fill");
  const right = marks.some(({ spec }) => spec.axis === "right");
  if (normalized || right) return faults;
  const visible = values.filter((value) => value >= unit);
  const doubtful = values.filter((value) => value > 0 && value < unit).length;
  if (boxes.length < visible.length || boxes.length > visible.length + doubtful) {
    faults.push(`${boxes.length} bars are drawn for ${visible.length} values`);
    return faults;
  }
  const measures = marks.flatMap(({ info }) => info.measures);
  const adds = measures.every((name) => {
    const column = columnNamed(result.columns, name);
    return column !== undefined && isAdditive(column);
  });
  if (adds && measures.length > 0) {
    const drawn = boxes.reduce((sum, box) => sum + length(box), 0);
    const total = values.reduce((sum, value) => sum + value, 0);
    if (Math.abs(drawn - total) > unit * (boxes.length + 2) + total * 0.005) {
      faults.push(
        `the bars stand for ${drawn.toPrecision(6)}, the rows for ${total.toPrecision(6)}`,
      );
    }
  }
  return faults;
}

function lineFaults(read: DrawingRead, marks: readonly DataMark[], cutOff: number): string[] {
  const faults: string[] = [];
  const stepped = marks.some(
    ({ spec }) => typeof spec.curve === "string" && spec.curve.startsWith("step"),
  );
  let past = 0;
  for (const run of read.runs) {
    // Rules (a goal line) are level: two points.
    if (run.points.length < 3) continue;
    for (let index = 1; index < run.points.length; index++) {
      const [x, y] = run.points[index] ?? [0, 0];
      const [before] = run.points[index - 1] ?? [0, 0];
      if (!stepped && x < before - ROUNDING) {
        faults.push("a line runs back along its axis: rows are drawn over each other");
        return faults;
      }
      if (y < run.plot.y0 - ROUNDING || y > run.plot.y1 + ROUNDING) past++;
    }
  }
  if (past > 0 && cutOff === 0)
    faults.push(`${past} points pass the plot's edge, and no issue says so`);
  return faults;
}

function pieFaults(read: DrawingRead, marks: readonly DataMark[], options: ChartConfig): string[] {
  const faults: string[] = [];
  const amounts: number[] = [];
  for (const { spec, info } of marks) {
    const category = fieldOf(spec, "category");
    const value = fieldOf(spec, "value");
    if (category === undefined || value === undefined) return faults;
    // Herceg sums a slice's rows.
    const slices = new Map<string, number>();
    const shown = shownRows(spec, info.table, options);
    shown.forEach((drawn, row) => {
      if (!drawn) return;
      const key = String(info.table.value(category, row));
      slices.set(key, (slices.get(key) ?? 0) + (info.table.numbers(value)[row] ?? 0));
    });
    amounts.push(...[...slices.values()].filter((amount) => amount > 0));
  }
  const whole = amounts.reduce((sum, amount) => sum + amount, 0);
  // Slices are 2 px apart: a slice too thin for that is not drawn.
  const sectors = read.sectors.filter((sector) => sector.to - sector.from > 0.01);
  if (whole === 0) return sectors.length === 0 ? faults : ["a pie of nothing draws slices"];
  const byShare = (a: number, b: number) => a - b;
  const drawnShares = sectors.map((sector) => (sector.to - sector.from) / 360).sort(byShare);
  const shares = amounts.map((amount) => amount / whole).sort(byShare);
  const visible = shares.filter((share) => share > 0.01);
  if (drawnShares.length < visible.length || drawnShares.length > shares.length) {
    faults.push(`${drawnShares.length} slices are drawn for ${shares.length} parts`);
    return faults;
  }
  const gap = 4 / (2 * Math.PI * 60);
  const largest = (list: readonly number[]) => list.slice(-visible.length);
  largest(drawnShares).forEach((share, index) => {
    const expected = largest(shares)[index] ?? 0;
    if (Math.abs(share - expected) > gap + 0.005) {
      faults.push(
        `a slice of ${(expected * 100).toFixed(1)}% is drawn as ${(share * 100).toFixed(1)}%`,
      );
    }
  });
  return faults;
}

function pointFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
): string[] {
  const faults: string[] = [];
  const expected = marks.reduce(
    (sum, { spec, info }) => sum + rowsShown(spec, info.table, options),
    0,
  );
  // Points of a size are drawn as paths of two arcs: one sector each.
  const drawn = read.dots.length + read.sectors.length;
  if (drawn !== expected) faults.push(`${drawn} points are drawn for ${expected} rows`);
  const past = read.dots.filter(
    (dot) => beyond({ x0: dot.x, y0: dot.y, x1: dot.x, y1: dot.y }, dot.plot) > 0,
  ).length;
  if (past > 0) faults.push(`${past} points pass the plot's edge`);
  return faults;
}
