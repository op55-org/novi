import { PRECISION } from "./drawn.ts";
import type { Placed } from "./placed.ts";

/**
 * Areas, read row by row from what is drawn. An area is its two edges, and
 * Herceg writes each apart: within a pixel column only an edge's first,
 * lowest, highest, and last points (its guide, "Lines and areas: level of
 * detail"), so where rows crowd one edge can have a point the other has
 * not, or another row's. A top is therefore never paired with the bottom
 * beside it: each row is looked for at its own place, its top on one edge
 * and its bottom on the other, and an area that is thick at a place is
 * held to be of a row there.
 */

/** An area as drawn: its outline, along its upper edge and back along its lower. */
export interface Outline {
  points: readonly [number, number][];
  fill: string;
}

/** A place alone between gaps, drawn as a mark at its row's end. */
export interface Alone {
  at: [number, number];
  stroke: string;
}

export interface Layers {
  outlines: readonly Outline[];
  alone: readonly Alone[];
  placed: readonly Placed[];
  /** Where each place stands along the axis, as read from the drawing. */
  pixels: ReadonlyMap<string, number>;
  map: (pixel: number) => number;
  seen: (value: number) => number;
  /** What a value may be read off by, and the least thickness looked for. */
  tolerance: (value: number) => number;
  thin: number;
}

type Point = readonly [number, number];
interface Range {
  low: number;
  high: number;
}
/** An area at a place: where its two edges can be there, in pixels. */
interface Shape {
  fill: string;
  a: Range;
  b: Range;
}

/**
 * An outline's two edges, each left to right. They part at its right end;
 * of several points written there, the first is of one edge and the last
 * of the other, and those between may be of either.
 */
export function edgesOf(points: readonly Point[]): [Point[], Point[]] {
  const right = Math.max(...points.map(([x]) => x));
  const from = points.findIndex(([x]) => x === right);
  let to = from;
  while (to + 1 < points.length && points[to + 1]?.[0] === right) to++;
  const upper = points.slice(0, Math.max(from + 1, to));
  const lower = points.slice(Math.min(from + 1, to)).reverse();
  return [upper, lower];
}

/** The first index of an edge's points at or past a pixel. */
function firstAt(edge: readonly Point[], x: number): number {
  let low = 0;
  let high = edge.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((edge[middle]?.[0] ?? 0) < x) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Where an edge can be at a place, in pixels: at the point written there,
 * unless another place is written at the same tenth of a pixel (`shared`),
 * whose point it may be; else anywhere between the lowest and the highest
 * written in its pixel column, which its own was left out between; and
 * where the column has none, on the straight line between those beside it.
 * Undefined outside the edge.
 */
function reachAt(edge: readonly Point[], x: number, shared: boolean): Range | undefined {
  const range = (from: number, to: number): Range | undefined => {
    let out: Range | undefined;
    for (let index = firstAt(edge, from); index < edge.length; index++) {
      const [at, y] = edge[index] ?? [Number.POSITIVE_INFINITY, 0];
      if (at > to) break;
      out = out ? { low: Math.min(out.low, y), high: Math.max(out.high, y) } : { low: y, high: y };
    }
    return out;
  };
  const own = range(x - PRECISION / 2, x + PRECISION / 2);
  if (own !== undefined && !shared) return own;
  // The column holding the place, or either where it reads at their edge.
  const column = range(
    Math.floor(x - PRECISION / 2) - PRECISION / 2,
    Math.floor(x + PRECISION / 2) + 1 + PRECISION / 2,
  );
  if (column !== undefined) return column;
  const next = firstAt(edge, x);
  const [a, b] = [edge[next - 1], edge[next]];
  if (a === undefined || b === undefined) return undefined;
  const y = b[0] === a[0] ? b[1] : a[1] + ((x - a[0]) / (b[0] - a[0])) * (b[1] - a[1]);
  return { low: y, high: y };
}

/** The rows whose area is not drawn, and the thicknesses drawn where no row has one, by color. */
export function layerFaults({
  outlines,
  alone,
  placed,
  pixels,
  map,
  seen,
  tolerance,
  thin,
}: Layers): { missing: Placed[]; extra: { value: number; color: string }[] } {
  const places = [...pixels].map(([at, x]) => ({ at, x })).sort((a, b) => a.x - b.x);
  const shared = places.map(({ x }, index) =>
    [places[index - 1], places[index + 1]].some(
      (other) => other !== undefined && Math.abs(other.x - x) < PRECISION / 2,
    ),
  );
  const rows = new Map<string, Placed[]>();
  for (const own of placed) rows.set(own.at, [...(rows.get(own.at) ?? []), own]);
  const shown = new Set<Placed>();
  const extra: { value: number; color: string }[] = [];
  const reads = (range: Range, value: number) => {
    const ends = [seen(map(range.low)), seen(map(range.high))];
    const slack = tolerance(value);
    return value >= Math.min(...ends) - slack && value <= Math.max(...ends) + slack;
  };
  /** Whether an area can be a row's: its top at one edge and its bottom at the other. */
  const fits = (row: Placed, { fill, a, b }: Shape): boolean => {
    if (row.color !== undefined && row.color !== fill) return false;
    const [low, high] = [seen(row.low), seen(row.high)];
    if (high === low) return false;
    if (!((reads(a, high) && reads(b, low)) || (reads(a, low) && reads(b, high)))) return false;
    // Where both edges say where they are, they are as far apart as the row is thick.
    if (a.low !== a.high || b.low !== b.high) return true;
    const thick = Math.abs(seen(map(a.low)) - seen(map(b.low)));
    return Math.abs(thick - (high - low)) <= tolerance(high - low);
  };
  const areas = outlines.map(({ points, fill }) => {
    const [one, other] = edgesOf(points);
    const xs = points.map(([x]) => x);
    return { one, other, fill, left: Math.min(...xs), right: Math.max(...xs) };
  });
  for (const [index, { at, x }] of places.entries()) {
    const here = rows.get(at) ?? [];
    // An area whose edges cannot meet at a place is of a row there; one whose
    // edges can, where rows crowd, may be of one no other area shows.
    const thick: Shape[] = [];
    const either: Shape[] = [];
    for (const { one, other, fill, left, right } of areas) {
      if (x < left - PRECISION / 2 || x > right + PRECISION / 2) continue;
      const a = reachAt(one, x, shared[index] ?? false);
      const b = reachAt(other, x, shared[index] ?? false);
      if (a === undefined || b === undefined) continue;
      const [below, above] = [Math.max(a.low, b.low), Math.min(a.high, b.high)];
      const apart = below > above ? Math.abs(seen(map(below)) - seen(map(above))) : 0;
      if (apart >= thin) thick.push({ fill, a, b });
      else if (a.low !== b.low || a.high !== b.high || a.low !== a.high) {
        either.push({ fill, a, b });
      }
    }
    // Each area to a row of its own, one already given moving to another where it can.
    const owner = new Map<Placed, Shape>();
    const give = (shape: Shape, tried: Set<Placed>): boolean =>
      here.some((row) => {
        if (tried.has(row) || !fits(row, shape)) return false;
        tried.add(row);
        const before = owner.get(row);
        if (before !== undefined && !give(before, tried)) return false;
        owner.set(row, shape);
        return true;
      });
    for (const shape of thick) {
      if (give(shape, new Set())) continue;
      const { a, b, fill } = shape;
      extra.push({ value: Math.abs(seen(map(a.low)) - seen(map(b.low))), color: fill });
    }
    for (const shape of either) {
      if (owner.size === here.length) break;
      give(shape, new Set());
    }
    for (const row of owner.keys()) shown.add(row);
  }
  for (const { at, stroke } of alone) {
    const own = placed.find((row) => {
      const x = pixels.get(row.at);
      if (x === undefined || Math.abs(x - at[0]) > PRECISION + 1e-6 || shown.has(row)) return false;
      const end = seen(row.value < 0 ? row.low : row.high);
      return (
        (row.color === undefined || row.color === stroke) &&
        Math.abs(seen(map(at[1])) - end) <= tolerance(end)
      );
    });
    if (own !== undefined) shown.add(own);
    else extra.push({ value: Math.abs(seen(map(at[1])) - seen(0)), color: stroke });
  }
  const missing = placed.filter(
    (row) => !shown.has(row) && seen(row.high) - seen(row.low) >= thin && pixels.has(row.at),
  );
  return { missing, extra };
}
