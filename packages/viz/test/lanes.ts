import type { Box, Rect } from "./drawn.ts";
import { PRECISION, ROUNDING } from "./drawn.ts";
import { crowdedColumn, type Placed } from "./placed.ts";

/**
 * Bars where their places crowd along a number or time axis, read place by
 * place from what is drawn (Herceg's guide, "Marks", Bars: crowded
 * positions). In a column a pixel a bar wide, a bar's lane reaches from
 * zero to the nearest end of the rows standing there, then, lighter, on to
 * the farthest.
 *
 * A place is read to the tenth of a pixel SVG writes, so one at a column's
 * edge may stand on either side of it, and the reading does not choose:
 * its bars are looked for in both columns, and it stands in one that shows
 * them all. Every row is held to the lanes of a column its place may be
 * in, and every lane's ends to a row that may stand there; a place that
 * would have to stand in two columns at once stands in neither.
 */

/** The bars of one axis, and how their pixels are read. */
export interface Lanes {
  boxes: readonly Box[];
  placed: readonly Placed[];
  /** Where each place stands along its axis, as read from the drawing. */
  pixels: ReadonlyMap<string, number>;
  /** The bars side by side at a place. */
  slots: number;
  plot: Rect;
  /** Whether the places run up the page, the bars across it. */
  horizontal: boolean;
  /** The value at a pixel of the value axis, within what the plot shows. */
  map: (pixel: number) => number;
  seen: (value: number) => number;
  /** What the value axis' rounding comes to, in its units. */
  unit: number;
}

/** A lane of a column: the nearest and farthest ends of the rows it is of. */
interface Lane {
  /** The middle of its pixel along the axis. */
  middle: number;
  near: number;
  far: number;
  fill: string;
  sign: number;
}

/**
 * The values with no bar where their place may stand, and the ends of bars
 * no row there has; undefined where no place is crowded.
 */
export function crowdedBars({
  boxes,
  placed,
  pixels,
  slots,
  plot,
  horizontal,
  map,
  seen,
  unit,
}: Lanes): { missing: number[]; extra: number[] } | undefined {
  const [start, end] = horizontal ? [plot.y0, plot.y1] : [plot.x0, plot.x1];
  const standing = crowdedColumn([...pixels.values()], slots, start, end);
  const byPlace = new Map<string, Placed[]>();
  for (const own of placed) byPlace.set(own.at, [...(byPlace.get(own.at) ?? []), own]);
  const places = [...byPlace].flatMap(([at, bars]) => {
    const pixel = pixels.get(at);
    return pixel === undefined ? [] : [{ bars, pixel, ...standing(pixel) }];
  });
  if (places.length < byPlace.size || places.every(({ columns }) => columns.length === 0)) {
    return undefined;
  }
  const tolerance = (value: number) => unit * 2 + Math.abs(value) * 0.005;
  const near = (a: number, b: number) => Math.abs(a - b) <= tolerance(b);
  const root = seen(0);
  const hidden = (value: number) => Math.abs(seen(value) - root) < unit;
  const colored = (fill: string, own: Placed) => own.color === undefined || own.color === fill;

  const bars = boxes.map((box) => {
    const [from, to] = horizontal ? [box.y0, box.y1] : [box.x0, box.x1];
    const [a, b] = horizontal ? [map(box.x0), map(box.x1)] : [map(box.y1), map(box.y0)];
    return {
      middle: (from + to) / 2,
      low: seen(Math.min(a, b)),
      high: seen(Math.max(a, b)),
      fill: box.fill.toLowerCase(),
      opacity: box.opacity,
    };
  });
  const strongest = Math.max(...bars.map(({ opacity }) => opacity));
  const lanes = new Map<number, Lane[]>();
  const lanesIn = (from: number, to: number): Lane[] => {
    const found = lanes.get(from);
    if (found !== undefined) return found;
    const out: Lane[] = [];
    const slotsHere = new Map<string, typeof bars>();
    for (const bar of bars) {
      if (bar.middle <= from || bar.middle >= to) continue;
      const sign = bar.high + bar.low >= 2 * root ? 1 : -1;
      const key = JSON.stringify([Math.floor(bar.middle), sign, bar.fill]);
      slotsHere.set(key, [...(slotsHere.get(key) ?? []), bar]);
    }
    for (const [key, own] of slotsHere) {
      const [pixel, sign, fill] = JSON.parse(key) as [number, number, string];
      const reach = (bar: (typeof bars)[number]) => (sign > 0 ? bar.high : bar.low);
      const full = own.filter((bar) => bar.opacity >= strongest - 1e-6).map(reach);
      const all = own.map(reach);
      const farthest = (ends: number[]) =>
        ends.reduce((best, one) => (sign * (one - best) > 0 ? one : best), root);
      const middle = pixel + 0.5;
      out.push({ middle, near: farthest(full), far: farthest(all), fill, sign });
    }
    lanes.set(from, out);
    return out;
  };
  /** Whether a lane of a column reaches as far as a row's end, or farther. */
  const shows = (columnLanes: readonly Lane[], own: Placed): boolean => {
    if (hidden(own.value)) return true;
    const value = seen(own.value);
    const sign = value >= root ? 1 : -1;
    return columnLanes.some(
      (lane) =>
        lane.sign === sign &&
        colored(lane.fill, own) &&
        sign * (value - lane.near) >= -tolerance(value) &&
        sign * (lane.far - value) >= -tolerance(value),
    );
  };

  const missing: number[] = [];
  const accepted = places.map(({ bars: own, columns, apart, group, pixel }) => {
    const held = columns.filter(({ from, to }) =>
      own.every((one) => shows(lanesIn(from, to), one)),
    );
    // Standing apart, each row has a bar of its own in the place's group.
    const left = bars.filter(({ middle }) => Math.abs(middle - pixel) <= group / 2 + PRECISION);
    const alone =
      apart &&
      own.every((one) => {
        if (hidden(one.value)) return true;
        const at = left.findIndex(
          (bar) =>
            colored(bar.fill, one) &&
            near(bar.low, seen(one.low)) &&
            near(bar.high, seen(one.high)),
        );
        if (at < 0) return false;
        left.splice(at, 1);
        return true;
      });
    if (held.length === 0 && !alone) {
      const all = columns.flatMap(({ from, to }) => lanesIn(from, to));
      const lost = own.filter((one) => !shows(all, one));
      missing.push(...(lost.length > 0 ? lost : own).map(({ value }) => value));
    }
    return { own, held: new Set(held.map(({ from }) => from)), alone, pixel, group };
  });

  /** Whether a bar's end, at a pixel along the axis, is a row's of a place standing apart there. */
  const isApart = (middle: number, reach: number, fill: string) =>
    accepted.some(
      ({ own, alone, pixel, group }) =>
        alone &&
        Math.abs(middle - pixel) <= group / 2 + ROUNDING &&
        own.some((one) => colored(fill, one) && near(reach, seen(one.value))),
    );
  const extra: number[] = [];
  // The one column a lane's end says a place stands in, where it alone has that end.
  const settled = new Map<(typeof accepted)[number], number>();
  const origins = new Map(places.flatMap(({ columns }) => columns).map((one) => [one.from, one]));
  const inColumns = (middle: number) =>
    [...origins.values()].some(({ from, to }) => middle > from && middle < to);
  for (const { from, to } of origins.values()) {
    const here = accepted.filter(({ held }) => held.has(from));
    for (const lane of lanesIn(from, to)) {
      for (const reach of new Set([lane.near, lane.far])) {
        if (Math.abs(reach - root) < unit) continue;
        const whose = here.filter(({ own }) =>
          own.some((one) => colored(lane.fill, one) && near(reach, seen(one.value))),
        );
        const [only] = whose;
        // A place that may be crowded and is not has its bars where its column would be.
        if (only === undefined) {
          if (!isApart(lane.middle, reach, lane.fill)) extra.push(Math.abs(reach - root));
        } else if (whose.length === 1) {
          if ((settled.get(only) ?? from) !== from) extra.push(Math.abs(reach - root));
          settled.set(only, from);
        }
      }
    }
  }
  // A bar in no column is of a place standing apart.
  for (const bar of bars) {
    if (bar.high - bar.low < unit || inColumns(bar.middle)) continue;
    const own = accepted.some(
      ({ own, alone, pixel, group }) =>
        alone &&
        Math.abs(bar.middle - pixel) <= group / 2 + ROUNDING &&
        own.some((one) => near(bar.low, seen(one.low)) && near(bar.high, seen(one.high))),
    );
    if (!own) extra.push(bar.high - bar.low);
  }
  return { missing, extra };
}
