import type { ResultSet } from "@novi/core";
import { columnNamed, EMPTY } from "../src/index.ts";
import { fieldOf } from "./accounting.ts";
import { addsUp } from "./adds.ts";
import type { DrawingRead, Ramp, Rect } from "./drawn.ts";
import { type DataMark, keyOf, type Naming, rowValue } from "./placed.ts";
import { keysInOrder, says, ticksOf, writtenNumber } from "./texts.ts";

/**
 * A heatmap's cells, read as bars are: Herceg draws up to 4,096 cells with
 * a value as one rectangle each in SVG (its guide "Marks", Heatmaps), in
 * bands of each axis (a category's values in the result's order, the
 * first at the top of the side axis; a number's or a time's ascending,
 * upward along the side axis).
 * Each row with a place on both axes and a value has its cell, with the
 * sum of the rows sharing it where its measure adds up, else the last: in
 * the bands the axes name for its two places (a band for each place a row
 * holds, a value or none, so rows of none leave a gap), a band wide and high, in the color its value takes on the color
 * scale the legend draws, whose ends are the lowest and highest values
 * drawn: along it by the value, or by its logarithm where the mark's
 * colors are logarithmic (`colorType: "log"`). A grid of more cells is one image, and only its rows are
 * accounted for.
 */

/** A hex color's channels. */
export function rgb(color: string): [number, number, number] | undefined {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (hex === undefined) return undefined;
  const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join("") : hex;
  return [0, 2, 4].map((at) => Number.parseInt(full.slice(at, at + 2), 16)) as [
    number,
    number,
    number,
  ];
}

/** The color a ramp gives a share of its length: between the stops around it. */
export function rampAt(ramp: Ramp, share: number): [number, number, number] | undefined {
  const stops = ramp.stops
    .map((stop) => ({ offset: stop.offset, color: rgb(stop.color) }))
    .filter((stop): stop is { offset: number; color: [number, number, number] } => !!stop.color);
  const first = stops[0];
  if (first === undefined) return undefined;
  if (share <= first.offset) return first.color;
  for (let index = 1; index < stops.length; index++) {
    const before = stops[index - 1] ?? first;
    const after = stops[index] ?? first;
    if (share <= after.offset) {
      const t = (share - before.offset) / (after.offset - before.offset || 1);
      return before.color.map(
        (channel, at) => channel + t * ((after.color[at] ?? 0) - channel),
      ) as [number, number, number];
    }
  }
  return stops.at(-1)?.color;
}

/** How far two colors are apart: their channels' largest difference, of 255. */
export function apart(a: readonly number[], b: readonly number[]): number {
  return Math.max(...a.map((channel, at) => Math.abs(channel - (b[at] ?? 0))));
}

/** Channels two colors of one value may differ by: the ramp's own interpolation, and rounding. */
export const COLOR_SLACK = 12;

/** The bands of a heatmap's axis: its places' keys in the order Herceg lays them. */
function bandsOf(result: ResultSet, field: string, keys: ReadonlySet<string>): string[] {
  const column = columnNamed(result.columns, field);
  const numeric = column?.encoding === "f64" || column?.encoding === "epoch-ms";
  if (!numeric) return keysInOrder(result, field).filter((key) => keys.has(key));
  return [...keys].filter((key) => key !== EMPTY).sort((a, b) => Number(a) - Number(b));
}

/** Faults of a heatmap's cells, against its result. */
export function cellFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
): string[] {
  const faults: string[] = [];
  for (const { spec } of marks) {
    if (spec.type !== "heatmap") continue;
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    const color = fieldOf(spec, "color");
    const plot = read.plots[0];
    if (x === undefined || y === undefined || color === undefined || plot === undefined) continue;
    // Past 4,096 cells, Herceg draws one image.
    if (read.images > 0) continue;
    const numeric = (field: string) => {
      const encoding = columnNamed(result.columns, field)?.encoding;
      return encoding === "f64" || encoding === "epoch-ms";
    };
    // Each cell's rows: a place on each axis and a value. A cell of a measure
    // that adds up shows its rows' sum; of any other, its last row.
    const column = columnNamed(result.columns, color);
    const summed = column !== undefined && addsUp(column);
    const cells = new Map<string, { x: string; y: string; value: number }>();
    // The places of rows with a place on both axes, a value or none: a
    // row of no value is a gap in its bands, which stand all the same.
    const places = { x: new Set<string>(), y: new Set<string>() };
    for (let row = 0; row < result.rowCount; row++) {
      // A number or a time places a cell where it is finite.
      const placed = (field: string) => {
        const at = rowValue(result, field, row);
        return !numeric(field) || (typeof at === "number" && Number.isFinite(at));
      };
      if (!placed(x) || !placed(y)) continue;
      const xKey = keyOf(rowValue(result, x, row));
      const yKey = keyOf(rowValue(result, y, row));
      places.x.add(xKey);
      places.y.add(yKey);
      const value = rowValue(result, color, row);
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const at = JSON.stringify([xKey, yKey]);
      const before = summed ? (cells.get(at)?.value ?? 0) : 0;
      cells.set(at, { x: xKey, y: yKey, value: before + value });
    }
    const boxes = read.boxes.filter(
      (box) =>
        box.x1 - box.x0 > 0.05 &&
        box.y1 - box.y0 > 0.05 &&
        box.x0 >= plot.x0 - 0.5 &&
        box.x1 <= plot.x1 + 0.5 &&
        box.y0 >= plot.y0 - 0.5 &&
        box.y1 <= plot.y1 + 0.5,
    );
    if (boxes.length !== cells.size) {
      faults.push(`${boxes.length} cells are drawn for ${cells.size} rows`);
      continue;
    }
    if (cells.size === 0) continue;
    // The color scale the legend draws, from the lowest value drawn to the highest.
    const values = [...cells.values()].map((cell) => cell.value);
    const lowest = Math.min(...values);
    const highest = Math.max(...values);
    const log = spec.colorType === "log";
    const ramp = read.ramps[0];
    if (ramp === undefined) {
      faults.push("its cells' colors are drawn with no scale to read them by");
      continue;
    }
    const low = writtenNumber(ramp.low ?? "");
    const high = writtenNumber(ramp.high ?? "");
    // Each end says its value, or is written as the column writes it (a
    // format a person chose may write a value short of its last digit as 0).
    const end = (text: string | undefined, read: typeof low, value: number) =>
      read !== undefined && (says(read, value) || text === naming.written(color, value));
    if (!end(ramp.low, low, lowest) || !end(ramp.high, high, highest)) {
      faults.push(
        `its color scale runs from ${ramp.low ?? "nothing"} to ${ramp.high ?? "nothing"} for values from ${naming.written(color, lowest)} to ${naming.written(color, highest)}`,
      );
    }
    // The bands, each named where the axis names it.
    const xBands = bandsOf(result, x, places.x);
    const yBands = bandsOf(result, y, places.y);
    const width = (plot.x1 - plot.x0) / Math.max(1, xBands.length);
    const height = (plot.y1 - plot.y0) / Math.max(1, yBands.length);
    // The band a place along the side axis is in: from the top, or from the bottom for numbers.
    const upward = numeric(y);
    const row = (at: number) =>
      Math.floor(upward ? (plot.y1 - at) / height : (at - plot.y0) / height);
    for (const [side, field, bands] of [
      [false, x, xBands],
      [true, y, yBands],
    ] as const) {
      for (const tick of ticksOf(read, side)) {
        const at = side ? row(tick.y) : Math.floor((tick.x - plot.x0) / width);
        const key = bands[at];
        const name = key === undefined ? undefined : naming.value(field, key);
        const fits =
          name !== undefined &&
          (tick.text.endsWith("…") ? name.startsWith(tick.text.slice(0, -1)) : tick.text === name);
        if (!fits) {
          faults.push(`its axis writes “${tick.text}” over the cells of ${name ?? "no band"}`);
        }
      }
    }
    // Each cell in its bands, a band in size, in its value's color.
    let astray = 0;
    let sized = 0;
    let colored = 0;
    const seen = new Set<string>();
    for (const box of boxes) {
      const middle = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
      const xKey = xBands[Math.floor((middle.x - plot.x0) / width)];
      const yKey = yBands[row(middle.y)];
      const key = JSON.stringify([xKey, yKey]);
      const cell = cells.get(key);
      if (cell === undefined || seen.has(key)) {
        astray++;
        continue;
      }
      seen.add(key);
      if (!near(box, width, height)) sized++;
      const place = (value: number) => (log ? Math.log(value) : value);
      const share =
        highest === lowest
          ? undefined
          : (place(cell.value) - place(lowest)) / (place(highest) - place(lowest));
      const expected = share === undefined ? undefined : rampAt(ramp, share);
      const drawn = rgb(box.fill);
      if (expected !== undefined && (drawn === undefined || apart(drawn, expected) > COLOR_SLACK)) {
        colored++;
      }
    }
    if (astray > 0) faults.push(`${astray} cells stand where no row's places are`);
    if (sized > 0) faults.push(`${sized} cells are not a band wide and high`);
    if (colored > 0) {
      faults.push(`${colored} cells are not drawn in the color their value takes on the scale`);
    }
  }
  return faults;
}

/** Whether a box is a band wide and high, within Herceg's rounding. */
function near(box: Rect, width: number, height: number): boolean {
  return Math.abs(box.x1 - box.x0 - width) <= 0.6 && Math.abs(box.y1 - box.y0 - height) <= 0.6;
}
