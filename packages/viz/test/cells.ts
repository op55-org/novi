import type { ResultSet } from "@novi/core";
import { columnNamed, type DrawingIssue, EMPTY } from "../src/index.ts";
import { fieldOf } from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { dayOf, monthOf, weekdayOf } from "./days.ts";
import type { DrawingRead, Ramp, Rect } from "./drawn.ts";
import { drawnAsOne } from "./numbers.ts";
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
 *
 * A calendar's cells (`date`) are read the same way, in the bands of the
 * day each row falls on, by the suite's own days.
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

/** Where a heatmap's cells are to stand, and what each shows, worked out from the result. */
interface Cells {
  /** Each cell by its bands' keys. */
  cells: Map<string, { value: number; rows: number }>;
  /** The bands across, from the left, and down, from the top. */
  across: string[];
  down: string[];
  /** The name an axis is to write for a band, on an axis of names. */
  nameAcross?: (key: string) => string;
  nameDown?: (key: string) => string;
  /** Pixels a band may be wider or narrower than the others. */
  uneven: number;
}

/** A cell's key: its bands' across and down. */
const cellKey = (across: string | undefined, down: string | undefined) =>
  JSON.stringify([across, down]);

/**
 * Adds a row's value to its cell: summed where the measure adds up, else in
 * place of the last. The last row is the one shown whatever it holds: with
 * no value, its place is empty. An endless one is left out, and no last row.
 */
function put(
  cells: Cells["cells"],
  key: string,
  value: string | number | boolean | null,
  summed: boolean,
): void {
  const before = cells.get(key);
  if (value === null || Number.isNaN(value)) {
    if (!summed) cells.delete(key);
    return;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  cells.set(key, {
    value: (summed ? (before?.value ?? 0) : 0) + value,
    rows: (before?.rows ?? 0) + 1,
  });
}

/** The cells of a heatmap of two groupings. */
function cellsOfTwo(
  result: ResultSet,
  { x, y, color }: { x: string; y: string; color: string },
  summed: boolean,
  naming: Naming,
): Cells {
  const numeric = (field: string) => {
    const encoding = columnNamed(result.columns, field)?.encoding;
    return encoding === "f64" || encoding === "epoch-ms";
  };
  const cells: Cells["cells"] = new Map();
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
    put(cells, cellKey(xKey, yKey), rowValue(result, color, row), summed);
  }
  // Along the side axis, numbers and times run upward, names down.
  const down = bandsOf(result, y, places.y);
  return {
    cells,
    across: bandsOf(result, x, places.x),
    down: numeric(y) ? down.reverse() : down,
    nameAcross: (key) => naming.value(x, key),
    nameDown: (key) => naming.value(y, key),
    uneven: 0,
  };
}

/** Whole numbers from the least to the greatest of some, as keys. */
function range(values: readonly number[]): string[] {
  if (values.length === 0) return [];
  const least = Math.min(...values);
  return Array.from({ length: Math.max(...values) - least + 1 }, (_, at) => String(least + at));
}

/**
 * The cells of a calendar, by the suite's own days (`days.ts`): a column
 * for each week from the first that holds a day to the last, starting on
 * the result's week start, and a row for each weekday; or a row for each
 * month from the first to the last, and a column for each of 31 days.
 * Weeks run along a time axis, so one a clock change shortens or
 * lengthens by an hour is as much narrower or wider.
 */
function cellsOfDays(
  result: ResultSet,
  { date, color, layout }: { date: string; color: string; layout: unknown },
  summed: boolean,
): Cells {
  const cells: Cells["cells"] = new Map();
  const start = result.weekStart ?? 1;
  const months = layout === "months";
  const across: number[] = [];
  const down: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const at = rowValue(result, date, row);
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    const value = rowValue(result, color, row);
    if (typeof value === "number" && Math.abs(value) === Number.POSITIVE_INFINITY) continue;
    const day = dayOf(at, result.timeZone);
    const weekday = (weekdayOf(day) - start + 7) % 7;
    const { month, date: number } = monthOf(day);
    const x = months ? number : (day - weekday) / 7;
    const y = months ? month : weekday;
    across.push(x);
    down.push(y);
    put(cells, cellKey(String(x), String(y)), value, summed);
  }
  const written = (options: Intl.DateTimeFormatOptions, day: number) =>
    new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(day * 86_400_000);
  if (months) {
    return {
      cells,
      across: range([1, 31]),
      down: range(down),
      nameAcross: (key) => key,
      nameDown: (key) =>
        written({ month: "short", year: "numeric" }, Date.UTC(1970, Number(key), 1) / 86_400_000),
      uneven: 0,
    };
  }
  const weeks = [...new Set(across)].sort((a, b) => a - b);
  const [first = 0] = weeks;
  const last = weeks.at(-1) ?? first;
  return {
    cells,
    across: Array.from({ length: Math.round(last - first) + 1 }, (_, at) => String(first + at)),
    down: range([0, 6]),
    // 1970-01-04 was a Sunday, day 3.
    nameDown: (key) => written({ weekday: "short" }, 3 + ((start + Number(key)) % 7)),
    uneven: 1 / 168,
  };
}

/**
 * The cells a calendar with no room for the earliest leaves out, and says
 * so: the earliest days, holding as many rows as it counts.
 */
function withoutEarlier(own: Cells, rows: number, months: boolean): Cells {
  const band = (key: string) => Number((JSON.parse(key) as string[])[months ? 1 : 0]);
  const bands = months ? own.down : own.across;
  const kept = new Map(own.cells);
  let left = 0;
  let from = 0;
  while (left < rows && from < bands.length) {
    for (const [key, cell] of own.cells) {
      if (band(key) !== Number(bands[from])) continue;
      kept.delete(key);
      left += cell.rows;
    }
    from++;
  }
  // The bands left start at the first that holds a day.
  while (from < bands.length && ![...kept.keys()].some((key) => band(key) === Number(bands[from])))
    from++;
  const rest = bands.slice(from);
  return { ...own, cells: kept, ...(months ? { down: rest } : { across: rest }) };
}

/** Faults of a heatmap's cells, against its result. */
export function cellFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  issues: readonly DrawingIssue[] = [],
): string[] {
  const faults: string[] = [];
  for (const { spec } of marks) {
    if (spec.type !== "heatmap") continue;
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    const date = fieldOf(spec, "date");
    const color = fieldOf(spec, "color");
    const plot = read.plots[0];
    if (color === undefined || plot === undefined) continue;
    // Past 4,096 cells, Herceg draws one image.
    if (read.images > 0) continue;
    // Each cell's rows: a place on each axis and a value. A cell of a measure
    // that adds up shows its rows' sum; of any other, its last row.
    const column = columnNamed(result.columns, color);
    const summed = column !== undefined && addsUp(column);
    let own: Cells;
    if (date !== undefined) {
      const layout = spec.calendar;
      const earlier = issues.find((issue) => issue.reason === "no-room")?.rows ?? 0;
      own = withoutEarlier(
        cellsOfDays(result, { date, color, layout }, summed),
        earlier,
        layout === "months",
      );
    } else if (x !== undefined && y !== undefined) {
      own = cellsOfTwo(result, { x, y, color }, summed, naming);
    } else continue;
    const { cells, across, down } = own;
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
      // One with no room for its key says so.
      if (!issues.some(({ reason }) => reason === "color-key")) {
        faults.push("its cells' colors are drawn with no scale to read them by");
      }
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
    const width = (plot.x1 - plot.x0) / Math.max(1, across.length);
    const height = (plot.y1 - plot.y0) / Math.max(1, down.length);
    const row = (at: number) => Math.floor((at - plot.y0) / height);
    for (const [side, bands, nameOf] of [
      [false, across, own.nameAcross],
      [true, down, own.nameDown],
    ] as const) {
      if (nameOf === undefined) continue;
      for (const tick of ticksOf(read, side)) {
        const at = side ? row(tick.y) : Math.floor((tick.x - plot.x0) / width);
        const key = bands[at];
        const name = key === undefined ? undefined : nameOf(key);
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
    const one = drawnAsOne(lowest, highest) ? rgb(boxes[0]?.fill ?? "") : undefined;
    const seen = new Set<string>();
    for (const box of boxes) {
      const middle = { x: (box.x0 + box.x1) / 2, y: (box.y0 + box.y1) / 2 };
      const key = cellKey(across[Math.floor((middle.x - plot.x0) / width)], down[row(middle.y)]);
      const cell = cells.get(key);
      if (cell === undefined || seen.has(key)) {
        astray++;
        continue;
      }
      seen.add(key);
      if (!near(box, width, height, width * own.uneven * 2)) sized++;
      const place = (value: number) => (log ? Math.log(value) : value);
      const share =
        one !== undefined
          ? undefined
          : (place(cell.value) - place(lowest)) / (place(highest) - place(lowest));
      const expected = share === undefined ? one : rampAt(ramp, share);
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

/** Whether a box is a band wide and high, within Herceg's rounding and what bands may differ by. */
function near(box: Rect, width: number, height: number, uneven = 0): boolean {
  return (
    Math.abs(box.x1 - box.x0 - width) <= 0.6 + uneven && Math.abs(box.y1 - box.y0 - height) <= 0.6
  );
}
