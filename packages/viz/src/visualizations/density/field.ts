import { type Cell, type Cut, endOf, roundWidth } from "./cells.ts";

/**
 * The smooth surface contours are drawn of: each cell's amount spread over
 * its surroundings by a normal curve a cell wide each way, which for a
 * thousand rows or a hundred thousand is about what Scott's rule of a
 * density's bandwidth asks of cells as many as `cellsFor` cuts. Its value
 * at a place is the amount a cell there would hold. Nothing is spread past
 * the first and last cells, where no row is: what would fall outside is
 * folded back, so an amount against an edge is not halved there.
 */

/** Most cells' widths along an axis the surface is sampled in: past it a sample is a pixel or two. */
const MOST_STEPS = 100;

/** Standard deviations past which a normal curve adds nothing to see. */
const REACH = 4;

/** Where an axis is sampled, and how wide a cell's amount is spread along it. */
interface Samples {
  low: number;
  high: number;
  /** Between two samples: half the spread. */
  gap: number;
  count: number;
  /** The width of a cell drawn, which a value is the amount of. */
  width: number;
}

function samplesOf(cut: Cut): Samples {
  const range = cut.high - cut.low;
  const { width } = cut.binning;
  const spread = Math.max(width, range / MOST_STEPS);
  const count = Math.max(3, Math.round((2 * range) / spread) + 1);
  return { low: cut.low, high: cut.high, gap: range / (count - 1), count, width };
}

const placeOf = (samples: Samples, at: number): number =>
  at === samples.count - 1 ? samples.high : samples.low + at * samples.gap;

/** What of an amount in the middle of a cell falls on each sample near it: from `first` on. */
function spreadOf(samples: Samples, middle: number): { first: number; shares: number[] } {
  const { low, high, gap, count, width } = samples;
  const deviation = 2 * gap;
  const first = Math.max(0, Math.ceil((middle - REACH * deviation - low) / gap));
  const last = Math.min(count - 1, Math.floor((middle + REACH * deviation - low) / gap));
  const curve = (distance: number) => Math.exp(-0.5 * (distance / deviation) ** 2);
  const scale = width / (deviation * Math.sqrt(2 * Math.PI));
  const shares: number[] = [];
  for (let at = first; at <= last; at++) {
    const place = placeOf(samples, at);
    shares.push(
      scale *
        (curve(place - middle) +
          curve(place - (2 * low - middle)) +
          curve(place - (2 * high - middle))),
    );
  }
  return { first, shares };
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
  const spreads = (cut: Cut, samples: Samples) => {
    const held = new Map<number, ReturnType<typeof spreadOf>>();
    return (start: number) => {
      let spread = held.get(start);
      if (spread === undefined) {
        spread = spreadOf(samples, start / 2 + endOf(cut, start) / 2);
        held.set(start, spread);
      }
      return spread;
    };
  };
  const along = spreads(across, xs);
  const upward = spreads(up, ys);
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
