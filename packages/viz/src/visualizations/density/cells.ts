import { binEnd, binRange, binStart, EXACT_BINS } from "@novi/core";
import type { VizColumn } from "../../columns.ts";
import { above, binOf, compareDigits, difference, digitsOf, ratio } from "../../exact.ts";

/**
 * Cutting two numbers into cells. A number the query grouped into bins
 * keeps them; any other is cut here, into bins whose widths are round (1,
 * 2, or 5 times a power of ten) and whose edges are multiples of them, by
 * the arithmetic the query's own bins have, so a click on a cell filters by
 * the very edges its rows were put in by. Which cell a row is in, and where
 * a cell starts and ends, are worked out from its numbers' digits; doubles
 * say where a cell is drawn and nothing else. How many cells there are
 * depends on the rows and never on the size drawn: a card, a page, and a
 * picture show the same ones.
 */

/** A cell's extent along one axis. */
export interface Span {
  /** Its edges, in digits. */
  from: string;
  to: string;
  /**
   * Whether it holds its end too: the last cell, where the greatest value
   * lies on its edge, and a cell of its own would hold that value alone.
   * Never for whole numbers, whose last is a number like the others.
   */
  closed: boolean;
  /** Where its edges are drawn: apart, in the order of the edges. */
  low: number;
  high: number;
}

/** One number cut into cells along its axis. */
export interface Cut {
  /** A cell's width. */
  width: number;
  /** Whether the query made the bins: a row holds the start of its own. */
  made: boolean;
  /** Whether a cell is several of them, where they are more than can be told apart. */
  joined: boolean;
  /** The cell each row is in, by its place in the table; none for a row without a place. */
  spans: readonly (Span | undefined)[];
  /** Where the first cell starts and the last one ends; 0 and 1 where there are no rows. */
  low: number;
  high: number;
}

/**
 * The largest number drawn, either side of zero: an axis reaching much
 * further has no length a double can hold.
 */
export const LARGEST_DRAWN = Number.MAX_VALUE / 8;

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

/** How many cells to cut a number into. */
export interface Count {
  /** About how many, where they are cut here. */
  about: number;
  /** The most that can be told apart, past which the query's own bins are drawn several to a cell. */
  most: number;
}

/** The least of 1, 2, and 5 times a power of ten that is `count` or more. */
function roundUp(count: number): number {
  const power = 10 ** Math.floor(Math.log10(count));
  return power * ([1, 2, 5].find((digit) => power * digit >= count) ?? 10);
}

/** Which rows of the table are cut: flags by row. */
export interface Rows {
  /** Those drawn, which the cells reach over. */
  kept: Uint8Array;
  /** Those with a number along each axis, which are in a cell whether or not they are drawn. */
  placed: Uint8Array;
}

/**
 * A column cut into about so many cells over its rows drawn, or into the
 * bins the query made, or several of those. `valueAt` gives a row's number as the result holds
 * it: its digits where the column is carried so, else its double. `places`
 * are the doubles the column's values are drawn at.
 */
export function cutOf(
  column: VizColumn,
  valueAt: (row: number) => number | string,
  places: ArrayLike<number>,
  { kept, placed }: Rows,
  { about, most: limit }: Count,
): Cut {
  const made = column.binning !== undefined;
  const flagged = (flags: Uint8Array) => Array.from(flags.keys()).filter((row) => flags[row]);
  const drawn = flagged(kept);
  const rows = flagged(placed);
  const [first] = drawn;
  if (first === undefined) {
    return { width: column.binning?.width ?? 1, made, joined: false, spans: [], low: 0, high: 1 };
  }
  // The rows of the least and the greatest value: a column's places are in its values' order.
  const placeOf = (row: number) => places[row] ?? 0;
  const least = drawn.reduce((one, row) => (placeOf(row) < placeOf(one) ? row : one), first);
  const most = drawn.reduce((one, row) => (placeOf(row) > placeOf(one) ? row : one), first);
  const spans: (Span | undefined)[] = Array.from({ length: kept.length }, () => undefined);
  const ends = (width: number, joined = false): Cut => ({
    width,
    made,
    joined,
    spans,
    low: spans[least]?.low ?? 0,
    high: spans[most]?.high ?? 1,
  });
  const held = new Map<string, Span>();
  if (column.binning !== undefined) {
    const { binning } = column;
    const bins = (placeOf(most) - placeOf(least)) / binning.width + 1;
    if (bins > limit) {
      const width = binning.width * roundUp(bins / about);
      // By the middle of its bin, which is in one cell whichever way the bin's edges are rounded.
      const half = digitsOf(-binning.width / 2) ?? "0";
      for (const row of rows) {
        const value = valueAt(row);
        const middle =
          typeof value === "string" ? difference(value, half) : value + binning.width / 2;
        const { from, to } = binOf(middle, { width, origin: binning.origin });
        const [low, high] = [Number(from), Number(to)];
        const span = held.get(from) ?? { from, to, closed: false, low, high };
        held.set(from, span);
        spans[row] = span;
      }
      return ends(width, true);
    }
    for (const row of rows) {
      const value = valueAt(row);
      const from = digitsOf(value) ?? "";
      let span = held.get(from);
      if (span === undefined) {
        // Its end as a click on it says, by the same rule (`fromValue`).
        const end = binRange(value, binning, column.baseType)?.to ?? binEnd(Number(value), binning);
        const to = digitsOf(end) ?? from;
        const low = placeOf(row);
        // Bins too narrow for the doubles near them are still drawn, apart and in order.
        span = { from, to, closed: false, low, high: Math.max(Number(to), above(low)) };
        held.set(from, span);
      }
      spans[row] = span;
    }
    return ends(binning.width);
  }
  const greatest = valueAt(most);
  const width = widthOf(column, digitsOf(valueAt(least)) ?? "0", digitsOf(greatest) ?? "0", about);
  const binning = { width, origin: 0 };
  // Spans by where they start, and by what a row holds or a double's bin is named.
  const known = new Map<number | string, Span>();
  const spanOf = (value: number | string, closed = false): Span => {
    const key = typeof value === "number" ? binStart(value, binning) : value;
    let span = known.get(key);
    if (span !== undefined) return span;
    const bin = binOf(value, binning);
    span = held.get(bin.from) ?? {
      ...bin,
      closed,
      low: Number(bin.from),
      high: Number(bin.to),
    };
    held.set(bin.from, span);
    known.set(key, span);
    return span;
  };
  // Where the greatest value lies on an edge past the first, the cell before it holds it.
  let last: Span | undefined;
  if (column.baseType !== "integer") {
    const edge = binOf(greatest, binning).from;
    if (
      edge === digitsOf(greatest) &&
      compareDigits(binOf(valueAt(least), binning).from, edge) < 0
    ) {
      const before = difference(edge, digitsOf(width / 2) ?? "0");
      last = spanOf(typeof greatest === "string" ? before : Number(before), true);
    }
  }
  for (const row of rows) {
    const value = valueAt(row);
    spans[row] = last !== undefined && value === greatest ? last : spanOf(value);
  }
  return ends(width);
}

/**
 * The width of about `count` cells from the least value to the greatest: 1
 * or more for whole numbers, which lie on no edge between, and never so
 * narrow that two edges share a double, or that doubles are put in bins by
 * edges that round together (`EXACT_BINS`).
 */
function widthOf(column: VizColumn, least: string, most: string, count: number): number {
  const size = Math.max(Math.abs(Number(least)), Math.abs(Number(most)));
  const wanted = ratio(difference(most, least), String(count));
  // One value alone: a cell a tenth of it wide.
  const width = roundWidth(wanted > 0 ? wanted : size / 10 > 0 ? size / 10 : 1);
  const finest =
    column.baseType === "integer" ? Math.max(1, above(size) - size) : size / EXACT_BINS;
  if (width >= finest) return width;
  const power = Math.floor(Math.log10(finest));
  for (const digit of [1, 2, 5]) {
    const round = Number(`${digit}e${power}`);
    if (round >= finest) return round;
  }
  return Number(`1e${power + 1}`);
}

/** A cell with rows in it. */
export interface Cell {
  /** Its extent along each axis. */
  x: Span;
  y: Span;
  /** Its rows of the table. */
  rows: number[];
  /** Whether rows not drawn, for want of an amount to add, lie between its edges too. */
  others: boolean;
}

/** The cells the kept rows are in, in the order rows first hold them. */
export function cellsOf(across: Cut, up: Cut, kept: Uint8Array): Cell[] {
  const columns = new Map<Span, Map<Span, Cell>>();
  const cells: Cell[] = [];
  for (let row = 0; row < kept.length; row++) {
    const x = across.spans[row];
    const y = up.spans[row];
    if (!kept[row] || x === undefined || y === undefined) continue;
    let column = columns.get(x);
    if (column === undefined) {
      column = new Map();
      columns.set(x, column);
    }
    const cell = column.get(y);
    if (cell !== undefined) cell.rows.push(row);
    else {
      const made = { x, y, rows: [row], others: false };
      column.set(y, made);
      cells.push(made);
    }
  }
  for (let row = 0; row < kept.length; row++) {
    const [x, y] = [across.spans[row], up.spans[row]];
    const cell = kept[row] || !x || !y ? undefined : columns.get(x)?.get(y);
    if (cell !== undefined) cell.others = true;
  }
  return cells;
}
