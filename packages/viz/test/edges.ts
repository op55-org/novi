import type { ResultSet } from "@novi/core";
import { columnNamed, type HercegTable, type MarkInfo } from "../src/index.ts";
import { fieldOf, type Spec } from "./accounting.ts";
import { apart, COLOR_SLACK, rampAt, rgb } from "./cells.ts";
import type { DrawingRead } from "./drawn.ts";
import { amountIn } from "./numbers.ts";
import { type DataMark, type Naming, rowValue } from "./placed.ts";
import { says, writtenNumber } from "./texts.ts";

/**
 * Cells drawn between edges (a heatmap's `x1` to `x2` and `y1` to `y2`):
 * two numbers cut into cells, each cell a row of the mark's table that
 * stands for the rows of the result in it (`MarkInfo.members`). The suite
 * works out from the result which rows a cell's edges hold and what they
 * add up to, and reads each cell's rectangle and color.
 *
 * What the drawing says is which columns are cut (`MarkInfo.dimensions`,
 * across then up), which is added up (its only measure; none counts
 * rows), and where the edges are: any will do that hold every row once.
 */

/** Whether a mark draws cells between edges along both axes. */
export const isEdged = (spec: Spec): boolean =>
  spec.type === "heatmap" && fieldOf(spec, "x1") !== undefined && fieldOf(spec, "y1") !== undefined;

/** A cell as the result fills it: its edges, the rows in it, and their amount. */
export interface EdgedCell {
  x: readonly [number, number];
  y: readonly [number, number];
  rows: number[];
  amount: number;
  /** What a measure adds up to, in digits where they can write it; undefined where rows are counted. */
  digits: string | number | undefined;
}

interface Edged {
  cells: EdgedCell[];
  across: string;
  up: string;
  measure: string | undefined;
}

/** Whether a row's value lies between two edges; the last cell of an axis holds its end too. */
const holds = ([from, to]: readonly [number, number], value: number, end: number): boolean =>
  value >= from && (value < to || (value === to && to === end));

/** A mark's cells, filled from the result by the suite. */
export function edgedCells(
  { spec, table, info }: Pick<DataMark, "spec" | "table"> & { info: MarkInfo },
  result: ResultSet,
): Edged {
  const [across = "", up = ""] = info.dimensions;
  const measure = info.measures[0];
  const edges = (low: string, high: string) => {
    const from = table.numbers(fieldOf(spec, low) ?? "");
    const to = table.numbers(fieldOf(spec, high) ?? "");
    return Array.from({ length: table.length }, (_, row): readonly [number, number] => [
      from[row] ?? Number.NaN,
      to[row] ?? Number.NaN,
    ]);
  };
  const xs = edges("x1", "x2");
  const ys = edges("y1", "y2");
  const endX = Math.max(...xs.map(([, to]) => to));
  const endY = Math.max(...ys.map(([, to]) => to));
  const cells = xs.map((x, at): EdgedCell => {
    const y = ys[at] ?? [Number.NaN, Number.NaN];
    return { x, y, rows: [], amount: 0, digits: undefined };
  });
  const number = (field: string, row: number) => {
    const value = rowValue(result, field, row);
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  // Cells by where they start, each row in those whose edges hold it.
  const columns = new Map<string, { x: readonly [number, number]; cells: EdgedCell[] }>();
  for (const cell of cells) {
    const key = cell.x.join(" ");
    const column = columns.get(key) ?? { x: cell.x, cells: [] };
    column.cells.push(cell);
    columns.set(key, column);
  }
  for (let row = 0; row < result.rowCount; row++) {
    const x = number(across, row);
    const y = number(up, row);
    const amount = measure === undefined ? 1 : number(measure, row);
    if (x === undefined || y === undefined || amount === undefined || amount < 0) continue;
    for (const column of columns.values()) {
      if (!holds(column.x, x, endX)) continue;
      for (const cell of column.cells) if (holds(cell.y, y, endY)) cell.rows.push(row);
    }
  }
  for (const cell of cells) {
    cell.digits = measure === undefined ? undefined : amountIn(result, measure, cell.rows);
    cell.amount = measure === undefined ? cell.rows.length : Number(cell.digits ?? 0);
  }
  return { cells, across, up, measure };
}

/**
 * Faults of the cells a mark hands Herceg: each holds the rows its edges
 * do, no row in two, and shows their number or their sum. Rows in no cell
 * are counted by `account`.
 */
export function edgedFaults(
  { spec, table, info }: { spec: Spec; table: HercegTable; info: MarkInfo },
  result: ResultSet,
): string[] {
  const id = String(spec.id);
  const color = fieldOf(spec, "color");
  if (color === undefined) return [`${id} colors its cells by no field`];
  const { cells } = edgedCells({ spec, table, info }, result);
  const shown = table.numbers(color);
  let wrong = 0;
  let first: string | undefined;
  const seen = new Set<number>();
  let twice = 0;
  cells.forEach((cell, at) => {
    const drawn = shown[at] ?? Number.NaN;
    const near = Math.abs(cell.amount) * Number.EPSILON * Math.max(1, cell.rows.length);
    if (
      cell.rows.length === 0 ||
      !(Math.abs(drawn - cell.amount) <= near) ||
      JSON.stringify(info.members?.[at]) !== JSON.stringify(cell.rows)
    ) {
      wrong++;
      first ??= `${cell.x.join(" to ")} by ${cell.y.join(" to ")} shows ${drawn}; its ${cell.rows.length} rows are ${cell.amount}`;
    }
    for (const row of cell.rows) {
      if (seen.has(row)) twice++;
      seen.add(row);
    }
  });
  return [
    ...(wrong > 0 ? [`${id} hands Herceg ${wrong} rows the result does not hold (${first})`] : []),
    ...(twice > 0 ? [`${id} draws ${twice} rows in two cells`] : []),
  ];
}

/** Most cells Herceg draws as a rectangle each (its guide, "Export"); more are one image. */
const MOST_RECTANGLES = 4096;

/**
 * Faults of the cells drawn: a rectangle each, from edge to edge along
 * axes that run from the first cell's start to the last one's end, in the
 * color its amount takes on the legend's scale, from nothing to the
 * largest, or by logarithms from the least. Cells drawn in one color under
 * another mark, out of the legend, are read for their places alone.
 */
export function edgedDrawingFaults(
  read: DrawingRead,
  mark: DataMark,
  result: ResultSet,
  naming: Naming,
): string[] {
  const { spec } = mark;
  const { cells, measure } = edgedCells(mark, result);
  const plot = read.plots[0];
  if (plot === undefined || cells.length === 0 || cells.length > MOST_RECTANGLES) return [];
  const ends = (edges: readonly (readonly [number, number])[]) =>
    [Math.min(...edges.map(([from]) => from)), Math.max(...edges.map(([, to]) => to))] as const;
  const [lowX, highX] = ends(cells.map((cell) => cell.x));
  const [lowY, highY] = ends(cells.map((cell) => cell.y));
  const atX = (value: number) => plot.x0 + ((value - lowX) / (highX - lowX)) * (plot.x1 - plot.x0);
  const atY = (value: number) => plot.y1 - ((value - lowY) / (highY - lowY)) * (plot.y1 - plot.y0);
  const amounts = cells.map((cell) => cell.amount);
  const most = Math.max(...amounts);
  const least = Math.min(...amounts);
  const log = spec.colorType === "log";
  const colored = spec.legend !== false;
  const faults: string[] = [];
  const ramp = read.ramps[0];
  if (colored && ramp === undefined) {
    faults.push("its cells' colors are drawn with no scale to read them by");
  }
  if (colored && ramp !== undefined) {
    const written = (value: number) =>
      measure === undefined ? String(value) : naming.amount(measure, value);
    for (const [text, value] of [
      [ramp.low, log ? least : 0],
      [ramp.high, most],
    ] as const) {
      const number = writtenNumber(text ?? "");
      if (text !== written(value) && !(number !== undefined && says(number, value))) {
        faults.push(`its color scale ends at ${text ?? "nothing"} for ${written(value)}`);
      }
    }
  }
  const place = (value: number) => (log ? Math.log(value) : value);
  const from = log ? least : 0;
  const boxes = [...read.boxes];
  let missing = 0;
  let tinted = 0;
  for (const cell of cells) {
    const [x0, x1, y0, y1] = [atX(cell.x[0]), atX(cell.x[1]), atY(cell.y[1]), atY(cell.y[0])];
    // One narrower than a pixel may be drawn as nothing to read.
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    const at = boxes.findIndex(
      (box) =>
        Math.abs(box.x0 - x0) <= 0.6 &&
        Math.abs(box.x1 - x1) <= 0.6 &&
        Math.abs(box.y0 - y0) <= 0.6 &&
        Math.abs(box.y1 - y1) <= 0.6,
    );
    const box = boxes[at];
    if (box === undefined) {
      missing++;
      continue;
    }
    boxes.splice(at, 1);
    if (!colored || ramp === undefined || place(most) === place(from)) continue;
    const expected = rampAt(ramp, (place(cell.amount) - place(from)) / (place(most) - place(from)));
    const drawn = rgb(box.fill);
    if (expected !== undefined && (drawn === undefined || apart(drawn, expected) > COLOR_SLACK)) {
      tinted++;
    }
  }
  if (missing > 0) faults.push(`${missing} of ${cells.length} cells are not drawn at their edges`);
  if (tinted > 0) {
    faults.push(`${tinted} cells are not drawn in the color their amount takes on the scale`);
  }
  return faults;
}

/**
 * What cells between edges say in their tooltips: their amount, under the
 * measure's name or "Rows", headed by their stretch across ("Total: $20.00
 * – $40.00"; a whole number with a cell of its own, "Quantity: 3").
 */
export function edgedRows(
  mark: DataMark,
  result: ResultSet,
  naming: Naming,
): { label: string; value: string; place: string }[] {
  const { cells, across, measure } = edgedCells(mark, result);
  const whole = columnNamed(result.columns, across)?.baseType === "integer";
  return cells.map((cell) => {
    const [from, to] = cell.x;
    const [low, high] = [naming.amount(across, from), naming.amount(across, to)];
    const range = low === high ? `${from} – ${to}` : `${low} – ${high}`;
    return {
      label: measure === undefined ? "Rows" : naming.measure(measure, false),
      value:
        measure === undefined
          ? cell.amount.toLocaleString("en-US")
          : naming.amount(measure, cell.digits ?? cell.amount),
      place: `${naming.measure(across, false)}: ${whole && to - from === 1 ? low : range}`,
    };
  });
}
