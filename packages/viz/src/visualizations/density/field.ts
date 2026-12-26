import { above } from "../../exact.ts";
import { type Cell, type Cut, roundWidth, type Span } from "./cells.ts";

/**
 * The smooth surface contours are drawn of: each cell's amount spread over
 * its surroundings by a normal curve a cell wide each way, which for a
 * thousand rows or a hundred thousand is about what Scott's rule of a
 * density's bandwidth asks of cells as many as `cellsFor` cuts. Its value
 * at a place is the amount a cell there would hold, and the whole of it
 * holds what the cells do: nothing is spread past the first and last cells,
 * where no row is, but folded back at each end as often as the curve
 * reaches past one, and what is sampled of a curve adds up to all of it.
 */

/** Most cells' widths along an axis the surface is sampled in: past it a sample is a pixel or two. */
const MOST_STEPS = 100;

/** Standard deviations past which a normal curve adds nothing to see. */
const REACH = 4;

/** Where an axis is sampled, and how wide a cell's amount is spread along it. */
interface Samples {
  low: number;
  high: number;
  count: number;
  /** How far a cell's amount is spread, as a share of the axis. */
  spread: number;
  /** How many of the cells drawn the axis is long, one of which a value is the amount of. */
  cells: number;
}

function samplesOf(cut: Cut): Samples {
  const { low, high, width } = cut;
  const range = high - low;
  const cells = range / width;
  // Two samples to a cell, and no more than there are doubles to place them at.
  const size = Math.max(Math.abs(low), Math.abs(high));
  const places = Math.floor(range / (above(size) - size));
  const steps = Math.min(Math.max(2, Math.round(2 * Math.min(cells, MOST_STEPS))), places);
  return { low, high, count: Math.max(1, steps) + 1, spread: 2 / Math.max(2, steps), cells };
}

const placeOf = ({ low, high, count }: Samples, at: number): number =>
  at === count - 1 ? high : low + (at / (count - 1)) * (high - low);

/** What of an amount in the middle of a cell falls on each sample near it: from `first` on. */
function spreadOf(samples: Samples, span: Span): { first: number; shares: number[] } {
  const { low, high, count, spread, cells } = samples;
  const steps = count - 1;
  const middle = (span.low / 2 + span.high / 2 - low) / (high - low);
  const curve = (distance: number) => Math.exp(-0.5 * (distance / spread) ** 2);
  const reach = REACH * spread;
  const first = Math.max(0, Math.ceil((middle - reach) * steps));
  const last = Math.min(steps, Math.floor((middle + reach) * steps));
  // The curve and its images in the axis' two ends, as mirrors facing each other make them.
  const images = Math.ceil(reach / 2);
  const shares: number[] = [];
  let held = 0;
  for (let at = first; at <= last; at++) {
    const place = at / steps;
    let share = 0;
    for (let image = -images; image <= images; image++) {
      share += curve(place - middle - 2 * image) + curve(place + middle - 2 * image);
    }
    shares.push(share);
    // A sample stands for the step around it, half of one at either end.
    held += (at === 0 || at === steps ? share / 2 : share) / steps;
  }
  return { first, shares: shares.map((share) => share / held / cells) };
}

/** The surface over a grid of places: every x with every y, and its value there. */
export interface Field {
  x: Float64Array;
  y: Float64Array;
  value: Float64Array;
  most: number;
}

/** The surface of cells' amounts. */
export function fieldOf(
  across: Cut,
  up: Cut,
  cells: readonly Cell[],
  amounts: ArrayLike<number>,
): Field {
  const xs = samplesOf(across);
  const ys = samplesOf(up);
  const value = new Float64Array(xs.count * ys.count);
  const spreads = (samples: Samples) => {
    const held = new Map<Span, ReturnType<typeof spreadOf>>();
    return (span: Span) => {
      let spread = held.get(span);
      if (spread === undefined) {
        spread = spreadOf(samples, span);
        held.set(span, spread);
      }
      return spread;
    };
  };
  const along = spreads(xs);
  const upward = spreads(ys);
  cells.forEach((cell, index) => {
    const amount = amounts[index] ?? 0;
    const x = along(cell.x);
    const y = upward(cell.y);
    y.shares.forEach((byY, row) => {
      const start = (y.first + row) * xs.count + x.first;
      x.shares.forEach((byX, column) => {
        value[start + column] = (value[start + column] ?? 0) + amount * byY * byX;
      });
    });
  });
  const x = new Float64Array(value.length);
  const y = new Float64Array(value.length);
  let most = 0;
  for (let at = 0; at < value.length; at++) {
    x[at] = placeOf(xs, at % xs.count);
    y[at] = placeOf(ys, Math.floor(at / xs.count));
    most = Math.max(most, value[at] ?? 0);
  }
  return { x, y, value, most };
}

/** About this many levels up to the surface's highest point: more read as a blur in a key. */
const LEVELS = 7;

/**
 * The values contours are drawn at, the last at or above the surface's
 * highest point: round and evenly apart, or for logarithmic colors 1, 2,
 * and 5 times powers of ten, a hundredfold from the lowest to the highest.
 */
export function levelsOf(most: number, scale: "linear" | "log"): number[] {
  if (!(most > 0)) return [0, 1];
  if (scale === "linear") {
    const width = roundWidth(most / LEVELS);
    const count = Math.ceil(most / width);
    // Two at least, for a band between them.
    return Array.from({ length: Math.max(2, count) }, (_, at) =>
      Number(((at + 1) * width).toPrecision(12)),
    );
  }
  const levels: number[] = [];
  const top = Math.floor(Math.log10(most)) + 1;
  for (let power = top - 4; power <= top; power++) {
    for (const digit of [1, 2, 5]) {
      const level = Number(`${digit}e${power}`);
      if (level >= most / 100) levels.push(level);
      if (level >= most) return levels;
    }
  }
  return levels;
}
