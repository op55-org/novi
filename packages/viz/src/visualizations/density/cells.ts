import { type Binning, binEnd, binStart } from "@novi/core";
import type { VizColumn } from "../../columns.ts";
import { carriedAsDigits } from "../../exact.ts";

/**
 * Cutting two numbers into cells. A number the query grouped into bins
 * keeps them; any other is cut here, into bins whose widths are round (1,
 * 2, or 5 times a power of ten) and whose edges are multiples of them, by
 * the arithmetic the query's own bins have (`binStart`, `binEnd`), so a
 * click on a cell filters by the very edges its rows were put in by. How
 * many depends on the rows and never on the size drawn: a card, a page,
 * and a picture show the same cells.
 */

/** One number cut into cells along its axis. */
export interface Cut {
  binning: Binning;
  /** Whether the query made the bins: a row holds the start of its own. */
  made: boolean;
  /**
   * The last cell where it holds its end too: the greatest value lies on an
   * edge, and a cell of its own would hold that value alone. Never for
   * whole numbers, whose last is a number like the others.
   */
  closed: { from: number; to: number } | undefined;
  /** The first cell's start and the last one's end; 0 and 1 where there are no rows. */
  low: number;
  high: number;
}

/**
 * Cells across for this many rows, where no one says: about twice the cube
 * root (the Rice rule), so a cell holds more rows the more there are, from
 * 8, under which a shape is lost, to 40, past which a card's cells are too
 * small to point at.
 */
export const cellsFor = (rows: number): number =>
  Math.min(40, Math.max(8, Math.round(2 * Math.cbrt(rows))));

/** Cells up for this many across, so they stand about square on a page and on most cards. */
export const cellsUp = (across: number): number => Math.max(2, Math.round(across * 0.6));

/** The width nearest `width`, in proportion, that is 1, 2, or 5 times a power of ten. */
export function roundWidth(width: number): number {
  const power = Math.floor(Math.log10(width));
  const lead = width / 10 ** power;
  const digit = lead < Math.SQRT2 ? 1 : lead < Math.sqrt(10) ? 2 : lead < Math.sqrt(50) ? 5 : 10;
  // Read from its digits, so it is the double nearest the decimal.
  return Number(`${digit}e${power}`);
}

/** A column's kept values cut into about `count` cells, or into the bins the query made. */
export function cutOf(
  column: VizColumn,
  values: ArrayLike<number>,
  kept: Uint8Array,
  count: number,
): Cut {
  let least = Number.POSITIVE_INFINITY;
  let most = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < kept.length; row++) {
    if (!kept[row]) continue;
    const value = values[row] ?? 0;
    if (value < least) least = value;
    if (value > most) most = value;
  }
  const made = column.binning !== undefined;
  const none = least > most;
  const binning = column.binning ?? {
    width: none ? 1 : widthOf(column, least, most, count),
    origin: 0,
  };
  if (none) return { binning, made, closed: undefined, low: 0, high: 1 };
  if (made) return { binning, made, closed: undefined, low: least, high: binEnd(most, binning) };
  const low = binStart(least, binning);
  const last = binStart(most, binning);
  if (last === most && last > low && !isWhole(column)) {
    // The greatest value lies on an edge: the cell before it holds it.
    const from = binStart(last - binning.width / 2, binning);
    return { binning, made, closed: { from, to: last }, low, high: last };
  }
  return { binning, made, closed: undefined, low, high: binEnd(last, binning) };
}

/** Whether a column holds whole numbers, each its own double. */
const isWhole = (column: VizColumn): boolean =>
  column.baseType === "integer" && !carriedAsDigits(column);

/** The width of about `count` cells from `least` to `most`: 1 or more for whole numbers, which lie on no edge between. */
function widthOf(column: VizColumn, least: number, most: number, count: number): number {
  // Divided first: the range of the largest doubles is no double.
  const wanted = most / count - least / count;
  const size = Math.max(Math.abs(least), Math.abs(most));
  // One value alone: a cell a tenth of it wide.
  let width = roundWidth(wanted > 0 ? wanted : size > 0 ? size / 10 : 1);
  if (column.baseType === "integer") width = Math.max(1, width);
  // Numbers too close for their size have no edges between them.
  while (size + width === size) width *= 10;
  return width;
}

/** The start of the cell a value is in. */
export function startOf(cut: Cut, value: number): number {
  if (cut.made) return value;
  if (cut.closed !== undefined && value === cut.closed.to) return cut.closed.from;
  return binStart(value, cut.binning);
}

/** The end of the cell that starts at `start`. */
export const endOf = (cut: Cut, start: number): number => binEnd(start, cut.binning);

/** A cell with rows in it: where it starts along each axis, and its rows of the table. */
export interface Cell {
  x: number;
  y: number;
  rows: number[];
}

/** The cells the kept rows are in, in the order rows first hold them. */
export function cellsOf(
  across: Cut,
  up: Cut,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  kept: Uint8Array,
): Cell[] {
  const columns = new Map<number, Map<number, Cell>>();
  const cells: Cell[] = [];
  for (let row = 0; row < kept.length; row++) {
    if (!kept[row]) continue;
    const x = startOf(across, xs[row] ?? 0);
    const y = startOf(up, ys[row] ?? 0);
    let column = columns.get(x);
    if (column === undefined) {
      column = new Map();
      columns.set(x, column);
    }
    const cell = column.get(y);
    if (cell !== undefined) cell.rows.push(row);
    else {
      const made = { x, y, rows: [row] };
      column.set(y, made);
      cells.push(made);
    }
  }
  return cells;
}
