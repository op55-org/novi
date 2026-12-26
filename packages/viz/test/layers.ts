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
  /** Whether layers stand on one another: each then has a height at every place, and else at its own rows'. */
  stacked: boolean;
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

/** The first of some points or places, left to right, at or past a pixel. */
function firstAt(ascending: readonly (readonly [number, ...unknown[]])[], x: number): number {
  let low = 0;
  let high = ascending.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((ascending[middle]?.[0] ?? 0) < x) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Those of some points or places written at a tenth of a pixel. */
function writtenAt<One extends readonly [number, ...unknown[]]>(
  ascending: readonly One[],
  x: number,
): One[] {
  const out: One[] = [];
  for (let index = firstAt(ascending, x - PRECISION / 2); index < ascending.length; index++) {
    const one = ascending[index];
    if (one === undefined || one[0] > x + PRECISION / 2) break;
    out.push(one);
  }
  return out;
}

/**
 * The places a written point may be of: those that read at its tenth of a
 * pixel, and where none does, those a tenth beside it, since a place
 * halfway between two may be drawn at the one and read at the other.
 */
function placesOf<Place extends readonly [number, ...unknown[]]>(
  places: readonly Place[],
  x: number,
): Place[] {
  const here = writtenAt(places, x);
  if (here.length > 0) return here;
  return [...writtenAt(places, x - PRECISION), ...writtenAt(places, x + PRECISION)];
}

/**
 * Where an edge can be at a place, in pixels: at the point written there,
 * unless several places read at that tenth of a pixel, whose point it may be; else anywhere between the lowest and the highest
 * written in its pixel column, which its own was left out between; and
 * where the column has none, on the straight line between those beside it.
 * Undefined outside the edge.
 */
function reachAt(
  edge: readonly Point[],
  x: number,
  places: readonly (readonly [number, ...unknown[]])[],
): Range | undefined {
  const range = (from: number, to: number): Range | undefined => {
    let out: Range | undefined;
    for (let index = firstAt(edge, from); index < edge.length; index++) {
      const [at, y] = edge[index] ?? [Number.POSITIVE_INFINITY, 0];
      if (at > to) break;
      out = out ? { low: Math.min(out.low, y), high: Math.max(out.high, y) } : { low: y, high: y };
    }
    return out;
  };
  if (writtenAt(places, x).length < 2) {
    const own = [x, x - PRECISION, x + PRECISION].find(
      (at) => writtenAt(edge, at).length > 0 && placesOf(places, at).some((one) => one[0] === x),
    );
    if (own !== undefined) return range(own - PRECISION / 2, own + PRECISION / 2);
  }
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
  stacked,
  pixels,
  map,
  seen,
  tolerance,
  thin,
}: Layers): { missing: Placed[]; extra: { value: number; color: string }[] } {
  const places = [...pixels].map(([at, x]) => ({ at, x })).sort((a, b) => a.x - b.x);
  const along = places.map(({ at, x }) => [x, at] as const);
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
  for (const { at, x } of places) {
    const here = rows.get(at) ?? [];
    // An area whose edges cannot meet at a place is of a row there; one whose
    // edges can, where rows crowd, may be of one no other area shows.
    const thick: Shape[] = [];
    const either: Shape[] = [];
    for (const { one, other, fill, left, right } of areas) {
      if (x < left - PRECISION || x > right + PRECISION) continue;
      // Between its own rows an area runs straight past the others' places.
      if (!stacked && !here.some((row) => row.color === undefined || row.color === fill)) continue;
      const a = reachAt(one, x, along);
      const b = reachAt(other, x, along);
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
  // An area is thick at no point of its own but at a place: one of its rows', or of any layer's.
  for (const { one, other, fill } of areas) {
    for (const [edge, facing] of [
      [one, other],
      [other, one],
    ] as const) {
      for (const [x, y] of edge) {
        const known = placesOf(along, x).some(
          ([, at]) =>
            stacked ||
            (rows.get(at) ?? []).some((row) => row.color === undefined || row.color === fill),
        );
        const reach = known ? undefined : reachAt(facing, x, along);
        if (reach === undefined) continue;
        const thick = Math.min(
          ...[reach.low, reach.high].map((end) => Math.abs(seen(map(y)) - seen(map(end)))),
        );
        if (thick >= thin && !(y >= reach.low && y <= reach.high)) {
          extra.push({ value: thick, color: fill });
        }
      }
    }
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
  const missing = placed.filter((row) => !shown.has(row) && seen(row.high) - seen(row.low) >= thin);
  return { missing, extra };
}

/** A line's pieces, the rows it is of, and how its pixels are read. */
export interface Lines {
  runs: readonly (readonly Point[])[];
  /** The rows of its color, and a zero at each place filled in for a missing period (`at` undefined). */
  placed: readonly { at: string | undefined; value: number }[];
  pixels: ReadonlyMap<string, number>;
  map: (pixel: number) => number;
  tolerance: (value: number) => number;
}

/**
 * The values a line does not pass at their rows' places, and those of its
 * points that are no row's there. Of the rows sharing a pixel column a
 * line writes the first, lowest, highest, and last alone, as an area's
 * edge does: another is passed where it lies between them.
 */
export function lineRows({ runs, placed, pixels, map, tolerance }: Lines): {
  missing: number[];
  extra: number[];
} {
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance(b);
  const own = placed
    .flatMap(({ at, value }) => {
      const x = at === undefined ? undefined : pixels.get(at);
      return x === undefined ? [] : [[x, value] as const];
    })
    .sort((a, b) => a[0] - b[0]);
  const missing = own.filter(([x, value]) => {
    return !runs.some((run) => {
      const reach = reachAt(run, x, own);
      if (reach === undefined) return false;
      const [a, b] = [map(reach.low), map(reach.high)];
      const slack = tolerance(value);
      return value >= Math.min(a, b) - slack && value <= Math.max(a, b) + slack;
    });
  });
  const filled = placed.some(({ at }) => at === undefined);
  const extra = runs.flatMap((run) =>
    run.flatMap(([x, y]) => {
      const value = map(y);
      const known =
        placesOf(own, x).some((one) => near(value, one[1])) || (filled && near(value, 0));
      return known ? [] : [value];
    }),
  );
  // A row whose place cannot be read is not said to be drawn.
  const lost = placed.filter(({ at }) => at !== undefined && !pixels.has(at));
  return {
    missing: [...missing.map(([, value]) => value), ...lost.map(({ value }) => value)],
    extra,
  };
}
