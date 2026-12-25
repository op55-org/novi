import { type ResultSet, valueAt } from "@novi/core";
import type { ChartConfig } from "herceg";
import { renderToSVG, rule } from "herceg";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import {
  columnNamed,
  type Drawing,
  type DrawingIssue,
  gridModelOptions,
  type HercegTable,
  pairKey,
  pivotModelOptions,
  type StoredSettings,
  toHercegTable,
} from "../src/index.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import {
  fieldOf,
  fieldsOf,
  isOwnSpans,
  isSpans,
  placesOf,
  type Spec,
  specOf,
  unseen,
} from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { branchDrawingFaults, isBranching } from "./branches.ts";
import { cellFaults } from "./cells.ts";
import { chartClickFaults, gridClickFaults, pivotClickFaults, tileClickFaults } from "./clicks.ts";
import {
  type AxisSide,
  axisMap,
  type Box,
  beyond,
  type DrawingRead,
  headedBars,
  overlapDepth,
  PRECISION,
  type Rect,
  ROUNDING,
  readDrawing,
  SYMBOLS,
  valueSide,
} from "./drawn.ts";
import { edgedDrawingFaults, isEdged } from "./edges.ts";
import { handed } from "./handed.ts";
import {
  changeOf,
  digitsOf,
  placedResult,
  rowDigits,
  rowSum,
  shareOfGoal,
  sourceResult,
  writeDigits,
} from "./numbers.ts";
import { omissionFaults, reported } from "./omissions.ts";
import {
  barsByPlace,
  colorOf,
  colorScaleOf,
  crowdedColumn,
  cutFaults,
  type DataMark,
  hasColumn,
  keyOf,
  legendFaults,
  type Naming,
  namingOf,
  pairedBy,
  placedOf,
  rowValue,
  seriesField,
  slotsOf,
  stacks,
  valueFields,
  waterfallRoles,
  withHiddenAxesRead,
} from "./placed.ts";
import { preparedFaults } from "./prepared.ts";
import { regionFaults } from "./regions.ts";
import { endColumn, overAt } from "./spans.ts";
import {
  axisTitleFaults,
  categoryFaults,
  descriptionFaults,
  keysInOrder,
  labelTooltipFaults,
  markTextFaults,
  shortenedFaults,
  tileTextFaults,
  tooltipFaults,
  tooltipsOf,
  writtenNumber,
} from "./texts.ts";
import { wholeTickFaults } from "./whole.ts";
import { declared, writeCell } from "./written.ts";

/**
 * What a drawing shows, read from what Herceg draws (a chart's SVG, a
 * grid's cells, a tile's numbers), against its result: each observation
 * the drawing does not count as left out has its mark, with its value,
 * read back from the drawing, and nothing is drawn that stands for no row.
 * The expectation is the result's own values, row by row, never what the
 * visualization computed; the drawing's spec says only which columns a
 * mark places where.
 *
 * Every chart is also held to what it hands Herceg, digit for digit
 * (`prepared.ts`); to the rows a set end cuts off, by the suite's own
 * count; to its legend, each name against the series drawn in its color;
 * and a hidden value axis is read off the same chart drawn with it shown
 * (`placed.ts`). A row cut off is read as far as the plot shows it, and
 * counted by arithmetic; the cut never switches a comparison off.
 *
 * | Mark | Read |
 * | --- | --- |
 * | Bars, a histogram's bins | Each box's length along the value axis, by its ticks: the rows' values (shares, stacked to 100%; a bin's rows summed); each row's bar in the band the axis names for its place, reaching from its bottom to its top, in its series' color; no box over another |
 * | Lines | Each series' points, by its color: its rows' values; along a number or time axis each line's values in the axis' order; no line running back |
 * | Areas | Each series' thickness at each place, by its color, a stack's layers each their row's value; a place alone, the mark at each layer's top |
 * | Points | Each point's place on both axes, against the rows' two numbers, in its series' color |
 * | Points of groups of rows | A point for each group of a hierarchy the result holds, its size the number or the sum of the rows under it, amid the groups inside it (`branches.ts`) |
 * | Pies | Each slice's share of the whole, by its color; smaller slices gathered into one |
 * | Funnels | Each stage's width against the widest, as its amount against the largest |
 * | Treemaps | Each rectangle's area as its amount's share of the whole |
 * | Sunbursts | Each ring's slices as their groups' shares of the whole |
 * | Gauges | The arc's share of the dial, as the value between the dial's ends |
 * | Heatmaps of up to 4,096 cells | Each cell in the bands its axes name for its row's places, a band in size, in the color its value takes on the legend's scale, whose ends are the values' lowest and highest |
 * | Cells between edges, up to 4,096 | Each cell's rectangle from edge to edge, in the color the number or the sum of the rows between them takes on the legend's scale (`edges.ts`) |
 * | Candles, price bars | Each candle in time order: its reach the low and the high, its level edges (a body's top and bottom, a bar's ticks) the open and the close |
 * | Waterfalls | Each step's body, left to right, from the total before it to the total after it, by the suite's own running total along the result's rows |
 * | Segments | Each row's bar level, in the band of the line it is on, from its first time or number to its second as the mark holds them, as thick as the mark asks, in its series' color; no two on one line over each other |
 * | Regions of a map | Each country the result names, once, under a name its rows give it, with its number, in that number's color on the scale, its outline where the ground's is or a dot of a few pixels |
 * | Tiles | The number, the period compared, and a trend's line as a line |
 * | Tables, pivots | Each cell's text, as the result's value written |
 */

/**
 * What the suite knows of each kind of Herceg mark, registered once per
 * kind: `true` where it reads the mark from the drawing, as the table above
 * says; otherwise why not. A chart drawing a kind of data mark not here
 * fails until it is registered. Marks it does not read still have their
 * rows accounted for and their values held by what they hand Herceg (`account`,
 * `prepared.ts`): a box's values, a flow's amount, a spoke's value, and a
 * point's place are the result's, though their pixels are not read.
 */
export const MARK_KINDS: Readonly<Record<string, true | string>> = {
  bar: true,
  heatmap: true,
  histogram: true,
  line: true,
  area: true,
  point: true,
  pie: true,
  funnel: true,
  treemap: true,
  sunburst: true,
  gauge: true,
  candlestick: true,
  waterfall: true,
  segment: true,
  // A mark a chart draws itself is read where it draws level spans (`isSpans`).
  custom: true,
  boxplot:
    "A box stands for its rows' quartiles, which Herceg computes; reading them back needs its method of quartiles.",
  violin:
    "A violin's outline is a density Herceg estimates of its rows; its own test holds it to one worked out apart.",
  hexbin:
    "A hexagon holds the rows nearest its center, which the clicks read; its own test holds their number to one worked out apart.",
  graph:
    "Things stand where a layout puts them, which the reader does not work out; the items Herceg lists say who is linked to whom, and by which rows.",
  sankey: "A flow is a band between nodes whose width the reader does not yet measure.",
  radar: "A radar's points lie on spokes about a center the reader does not yet find.",
  geopoint: "Points stand on a projection of the earth the reader does not invert.",
  geoshape: true,
};

/** Herceg's mark types the suite reads from the drawing (`MARK_KINDS`). */
export const MARKS_READ: ReadonlySet<string> = new Set(
  Object.entries(MARK_KINDS).flatMap(([kind, read]) => (read === true ? [kind] : [])),
);

/** The size drawings are read at. */
export const SIZE = { width: 640, height: 360 };

/** Pixels two bars may share where Herceg's rounding lays them side by side. */
const TOUCHING = 1;

/**
 * The least thickness, in pixels, Herceg gives a stack at one position
 * along a number or time axis (its guide "Marks", Bars: stacks): stacks
 * are not drawn in columns, so positions closer than that overlap their
 * neighbours rather than vanish. Unstacked bars never cover a neighbour:
 * crowded, they stand in columns (`crowdedColumn`).
 */
const LEAST_BAR = 2;

/** The color of the rules the suite draws to measure where places stand: no palette's. */
const PROBE = "#ff00fe";

/**
 * Where each place along a number or time axis stands, in pixels, in
 * ascending order of the places: the same chart drawn again with a rule
 * at each (annotations take no part in an axis' domain), read back.
 * Undefined where the rules cannot be told apart.
 */
function positionPixels(
  options: ChartConfig,
  result: ResultSet,
  fields: readonly string[],
  along: "x" | "y",
): number[] | undefined {
  return pixelsOf(
    options,
    fields.flatMap((field) => [...numbersOf(result, field)]),
    along,
  );
}

/** Where some values along a number or time axis stand, in ascending order, each value once (`positionPixels`). */
function pixelsOf(
  options: ChartConfig,
  places: readonly number[],
  along: "x" | "y",
): number[] | undefined {
  const values = [...new Set(places.filter(Number.isFinite))].sort((a, b) => a - b);
  if (values.length === 0) return undefined;
  const rules = values.map((value) =>
    rule(
      along === "x"
        ? { x: value, stroke: PROBE, strokeWidth: 1, pick: false }
        : { y: value, stroke: PROBE, strokeWidth: 1, pick: false },
    ),
  );
  const svg = renderToSVG({ ...options, ...SIZE, marks: [...options.marks, ...rules] });
  // Herceg writes a rule as a line.
  const pixels = [...svg.matchAll(/<line([^>]*)\/>/g)].flatMap((match) => {
    const own = match[1] ?? "";
    if (!own.includes(`stroke="${PROBE}"`)) return [];
    const at = new RegExp(`\\s${along}1="([^"]+)"`).exec(own)?.[1];
    return at === undefined ? [] : [Number(at)];
  });
  if (pixels.length !== values.length) return undefined;
  // Ascending places run right along x and up along y.
  return pixels.sort((a, b) => (along === "x" ? a - b : b - a));
}

/** Where each value of a column stands along a number or time axis, by its key: `positionPixels` by value. */
function placePixels(
  options: ChartConfig,
  result: ResultSet,
  field: string,
  along: "x" | "y",
): Map<string, number> | undefined {
  const cached = PLACED.get(options)?.get(`${along}:${field}`);
  if (cached !== undefined) return cached ?? undefined;
  const values = [...new Set([...numbersOf(result, field)].filter(Number.isFinite))].sort(
    (a, b) => a - b,
  );
  const pixels = positionPixels(options, result, [field], along);
  const out =
    pixels === undefined || pixels.length !== values.length
      ? null
      : new Map(values.map((value, index) => [keyOf(value), pixels[index] ?? 0]));
  const own = PLACED.get(options) ?? new Map<string, Map<string, number> | null>();
  own.set(`${along}:${field}`, out);
  PLACED.set(options, own);
  return out ?? undefined;
}

/** The places read of each chart's options, by axis and field: each drawing is probed once. */
const PLACED = new WeakMap<ChartConfig, Map<string, Map<string, number> | null>>();

/** A result's column of numbers by row: NaN where a row has none, or not a number. */
function numbersOf(result: ResultSet, name: string): Float64Array {
  const index = result.columns.findIndex((column) => column.name === name);
  const data = result.data[index];
  const out = new Float64Array(result.rowCount).fill(Number.NaN);
  if (data === undefined) return out;
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueAt(data, row);
    if (typeof value === "number") out[row] = value;
  }
  return out;
}

/** A result's value of a column at a row, as a key: the value, or null. */
const keyAt = rowValue;

/** Whether a mark draws a field as categories: every row then has a place (the empty group). */
const categorical = (table: DataMark["table"], field: string) => {
  try {
    return table.kind(field) === "category";
  } catch {
    return false;
  }
};

/** Whether a chart's axis is logarithmic. */
const logAxis = (options: ChartConfig, axis: "x" | "y") => {
  const own = options[axis];
  return own !== undefined && "type" in own && own.type === "log";
};

/**
 * The rows of the result a mark places: each has a place along its
 * positions (a category always, the empty group for none; a number or time
 * where finite, above zero on a logarithmic axis) and in its series.
 */
function placedRows(
  { spec, table }: DataMark,
  result: ResultSet,
  positions: readonly { field: string; log?: boolean }[],
): boolean[] {
  const placed = Array.from({ length: result.rowCount }, () => true);
  const series = fieldOf(spec, "series");
  const all = [...positions, ...(series === undefined ? [] : [{ field: series }])];
  for (const { field, log } of all) {
    if (categorical(table, field)) continue;
    const values = numbersOf(result, field);
    for (let row = 0; row < result.rowCount; row++) {
      const value = values[row] ?? Number.NaN;
      if (!Number.isFinite(value) || (log && value <= 0)) placed[row] = false;
    }
  }
  return placed;
}

/** The mark's position and value fields, by its orientation. */
function alongOf(spec: Spec): {
  position: string | undefined;
  values: string[];
  horizontal: boolean;
} {
  const horizontal = spec.orient === "y";
  return {
    position: fieldOf(spec, horizontal ? "y" : "x"),
    values: fieldsOf(spec, horizontal ? "x" : "y"),
    horizontal,
  };
}

/**
 * Compares two lists of numbers as multisets, within `tolerance(value)`:
 * what is left unmatched in each. Both sorted, each value meets the
 * nearest one left of the other in order, which matches as many as can
 * be where values are farther apart than the tolerance is wide.
 */
function unmatched(
  drawn: readonly number[],
  expected: readonly number[],
  tolerance: (value: number) => number,
): { drawn: number[]; expected: number[] } {
  const left = [...drawn].sort((a, b) => a - b);
  const right = [...expected].sort((a, b) => a - b);
  const outLeft: number[] = [];
  const outRight: number[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i] ?? 0;
    const b = right[j] ?? 0;
    if (Math.abs(a - b) <= tolerance(b)) {
      i++;
      j++;
    } else if (a < b) {
      outLeft.push(a);
      i++;
    } else {
      outRight.push(b);
      j++;
    }
  }
  outLeft.push(...left.slice(i));
  outRight.push(...right.slice(j));
  return { drawn: outLeft, expected: outRight };
}

const short = (value: number) => Number(value.toPrecision(4)).toString();

/**
 * What is wrong with what a drawing shows, against its result and the
 * settings stored, which name the result's values (titles, formats).
 * Charts, tiles, grids, and pivots are read; a self-drawn element counts
 * for itself.
 */
export function drawingFaults(
  drawing: Drawing,
  given: ResultSet,
  stored: StoredSettings = {},
  resolved?: unknown,
  drawn?: ReturnType<typeof reported>,
): string[] {
  // Read as a drawing places it: numbers carried as digits at their
  // doubles, and written as their digits (`numbers.ts`).
  const result = placedResult(given, drawing.kind === "chart" ? sharedAxes(drawing, given) : []);
  switch (drawing.kind) {
    case "chart":
      return chartFaults(drawing, result, stored, orderOf(resolved), drawn);
    case "tile":
      return [...tileFaults(drawing, result, stored), ...tileClickFaults(drawing, result)];
    case "grid":
      return [...gridFaults(drawing, result, stored), ...gridClickFaults(drawing, result)];
    case "pivot":
      return [...pivotFaults(drawing, result, stored), ...pivotClickFaults(drawing, result)];
    case "element":
      return [];
  }
}

/** The columns each segment mark goes between: two numbers of the result on one axis. */
function sharedAxes(drawing: Extract<Drawing, { kind: "chart" }>, result: ResultSet): string[][] {
  return drawing.options.marks.flatMap((mark) => {
    const spec = specOf(mark);
    const ends = spec?.type === "segment" ? fieldsOf(spec, "x") : [];
    return ends.length === 2 && ends.every((name) => hasColumn(result, name)) ? [ends] : [];
  });
}

/** The data marks of a chart, each declared; faults for a mark the drawing does not declare. */
function declaredMarks(drawing: Extract<Drawing, { kind: "chart" }>): {
  marks: DataMark[];
  faults: string[];
} {
  const marks: DataMark[] = [];
  const faults: string[] = [];
  const annotations = new Set(drawing.annotations ?? []);
  for (const mark of drawing.options.marks) {
    const spec = specOf(mark);
    if (spec === undefined) continue;
    const id = typeof spec.id === "string" ? spec.id : undefined;
    const info = id === undefined ? undefined : drawing.marks[id];
    if (info) {
      // Read by the table Herceg was handed; `preparedFaults` holds the declared one to it.
      const table = handed(mark)?.table;
      if (table !== undefined) marks.push({ spec, table, info });
      continue;
    }
    if (id !== undefined && annotations.has(id)) continue;
    faults.push(`a ${String(spec.type)} mark is drawn that the drawing does not declare`);
  }
  return { marks, faults };
}

/** The words a chart's annotations write (a donut's total), each whole. */
function annotationWords(drawing: Extract<Drawing, { kind: "chart" }>): Set<string> {
  const annotations = new Set(drawing.annotations ?? []);
  const out = new Set<string>();
  for (const mark of drawing.options.marks) {
    const spec = specOf(mark);
    if (spec === undefined || typeof spec.id !== "string" || !annotations.has(spec.id)) continue;
    const label = spec.label;
    if (label !== null && typeof label === "object" && "text" in label) {
      if (typeof label.text === "string") out.add(label.text.trim());
    }
  }
  // A line drawn by the chart itself says what is written on it.
  for (const line of drawing.lines ?? []) if (line.label !== "") out.add(line.label.trim());
  return out;
}

/**
 * The order the settings ask a category axis for: the value of their
 * `sort`, the result's order where they have none, and any of the three
 * where the settings are not known.
 */
function orderOf(resolved: unknown): "data" | "descending" | "ascending" | undefined {
  if (resolved === null || typeof resolved !== "object") return undefined;
  const sort = "sort" in resolved ? resolved.sort : undefined;
  return sort === "descending" || sort === "ascending" ? sort : "data";
}

function chartFaults(
  drawing: Extract<Drawing, { kind: "chart" }>,
  result: ResultSet,
  stored: StoredSettings,
  order: "data" | "descending" | "ascending" | undefined,
  drawn?: ReturnType<typeof reported>,
): string[] {
  const { marks, faults } = declaredMarks(drawing);
  faults.push(...preparedFaults(drawing, result));
  faults.push(...cutFaults(drawing, marks, result));
  // Drawn once, with Herceg's own account of what each mark left out.
  const { svg, report, titles, listed } = drawn ?? reported(drawing, SIZE);
  faults.push(...omissionFaults(drawing, report, result));
  const read = withHiddenAxesRead(drawing, readDrawing(svg), SIZE);
  const naming = namingOf(result, stored);
  faults.push(...legendFaults(read, drawing, marks, result, naming));
  faults.push(...pairScaleFaults(marks, drawing.options, result));
  faults.push(...categoryFaults(read, marks, result, naming, order));
  const tooltips = tooltipsOf(drawing, marks, SIZE, titles);
  faults.push(...markTextFaults(read, marks, result, naming, stored));
  faults.push(
    ...labelTooltipFaults(
      read,
      marks,
      result,
      naming,
      stored,
      tooltips,
      annotationWords(drawing),
      drawing.issues?.some((issue) => issue.reason === "approximate"),
    ),
  );
  faults.push(...tooltipFaults(marks, result, naming, tooltips, stored));
  faults.push(...descriptionFaults(read, marks, result, naming));
  faults.push(...axisTitleFaults(read, marks, naming, stored));
  faults.push(
    ...shortenedFaults(drawing.options, marks, result, naming, read.description, titles, SIZE),
  );
  faults.push(...chartClickFaults(drawing, marks, result, listed, read.plots[0]));
  faults.push(...wholeTickFaults(read, marks, drawing.options, result));
  faults.push(...valueAxesFaults(read, drawing.options, stored));
  for (const issue of drawing.issues ?? []) {
    if (!read.description.includes(issue.message)) {
      faults.push(`its text alternative does not say "${issue.message}"`);
    }
  }
  if (result.truncated && !read.description.includes("Showing the first")) {
    faults.push("its text alternative does not say the result was cut short");
  }
  // Rows a chart says it cuts off pass the plot's edge; none other may.
  const cutOff = (drawing.issues ?? []).some((issue) => issue.reason === "cut-off");
  const of = (...types: string[]) => marks.filter(({ spec }) => types.includes(String(spec.type)));
  const options = drawing.options;
  const bars = of("bar", "histogram");
  if (bars.length > 0) faults.push(...barFaults(read, bars, options, result, cutOff, naming));
  const lines = of("line");
  if (lines.length > 0) faults.push(...lineFaults(read, lines, options, result, cutOff));
  const areas = of("area");
  if (areas.length > 0) {
    faults.push(...areaFaults(read, areas, options, result, cutOff, bars.length === 0));
  }
  const branching = of("point").filter(({ spec, info }) => isBranching(spec, info));
  for (const mark of branching) faults.push(...branchDrawingFaults(read, mark));
  const points = of("point").filter(({ spec, info }) => !isBranching(spec, info));
  if (points.length > 0) {
    // Shapes of other marks (bars, areas) may be small enough to be taken for points.
    const others = marks.length - points.length;
    faults.push(...pointFaults(read, points, options, result, cutOff, others));
  }
  const pies = of("pie");
  if (pies.length > 0) faults.push(...pieFaults(read, pies, options, result));
  const funnels = of("funnel");
  if (funnels.length > 0) faults.push(...funnelFaults(read, funnels, result));
  const treemaps = of("treemap");
  if (treemaps.length > 0) faults.push(...treemapFaults(read, treemaps, result));
  const sunbursts = of("sunburst");
  if (sunbursts.length > 0) faults.push(...sunburstFaults(read, sunbursts, result));
  const gauges = of("gauge");
  if (gauges.length > 0) faults.push(...gaugeFaults(read, gauges, result));
  const heatmaps = of("heatmap");
  if (heatmaps.length > 0) {
    faults.push(...cellFaults(read, heatmaps, result, naming, drawing.issues));
  }
  for (const mark of heatmaps) {
    if (isEdged(mark.spec)) faults.push(...edgedDrawingFaults(read, mark, result, naming));
  }
  const spans = marks.filter(({ spec }) => isSpans(spec));
  if (spans.length > 0) faults.push(...segmentFaults(read, spans, options, result));
  if (of("geoshape").length > 0) {
    faults.push(...regionFaults(drawing, marks, result, naming, SIZE));
  }
  const candles = of("candlestick");
  if (candles.length > 0) faults.push(...candleFaults(read, candles, result));
  const waterfalls = of("waterfall");
  if (waterfalls.length > 0) {
    faults.push(...waterfallFaults(read, waterfalls, result, stored, drawing.issues ?? []));
  }
  return faults;
}

/**
 * Faults of a chart of several value axes: each runs through zero, so a
 * height on one is a share of the same whole as on the other, unless a
 * person set its range (the left's `yMin` or `yMax`) or made it
 * logarithmic. Read from the ticks each axis writes, at the plot's ends,
 * to within half a pixel.
 */
function valueAxesFaults(
  read: DrawingRead,
  options: ChartConfig,
  stored: StoredSettings,
): string[] {
  // A legend on the right writes numbers there too (a year's series): only a declared axis is one.
  if (options.yRight === undefined && !options.yAxes?.length) return [];
  const plot = read.plots[0];
  const log = logAxis(options, "y");
  if (plot === undefined) return [];
  const set = typeof stored.yMin === "number" || typeof stored.yMax === "number";
  const faults: string[] = [];
  const sides: AxisSide[] = [];
  if (!set && !log) sides.push("left");
  if (options.yRight) sides.push("right");
  for (const axis of options.yAxes ?? []) sides.push(valueSide(axis.name, options));
  for (const side of sides) {
    const map = axisMap(read, side);
    if (!map) continue;
    const [low, high] = [map(plot.y1), map(plot.y0)].sort((a, b) => a - b) as [number, number];
    const half = Math.abs(map(plot.y0 + 0.5) - map(plot.y0));
    if (low > half || high < -half) {
      faults.push(
        `its ${side} axis runs from ${short(low)} to ${short(high)}, beside another, not through zero`,
      );
    }
  }
  return faults;
}

/** The color a mark draws each of its fields or series in, for telling its shapes apart. */
function colorsOf({ spec }: DataMark, options: ChartConfig): Set<string> {
  const own = spec.color;
  if (typeof own === "string") return new Set([own.toLowerCase()]);
  const { map } = colorScaleOf(options);
  // Fields drawn as series of their own are colored by their names.
  if (seriesField(spec) === undefined) {
    const fields = valueFields(spec).flatMap((field) => map.get(field) ?? []);
    if (fields.length > 0) return new Set(fields);
  }
  return new Set(map.values());
}

/** The colors a mark draws in, where it names any: undefined where every shape may be its. */
function ownColors(mark: DataMark, options: ChartConfig): Set<string> | undefined {
  const colors = colorsOf(mark, options);
  return colors.size > 0 ? colors : undefined;
}

// Bars.

function barFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  cutOff: boolean,
  naming: Naming,
): string[] {
  const faults: string[] = [];
  const boxes = read.boxes.filter((box) => box.x1 - box.x0 > 0.05 && box.y1 - box.y0 > 0.05);
  // A bar the plot shows nothing of, past an end set for the axis, is drawn
  // as a line of no length past the plot's edge, in its band (Herceg's
  // guide, "Marks": a value axis is clamped 1,024 pixels past the plot): it
  // is read for its band alone.
  const hidden = read.boxes.filter((box) => {
    const [across, along] = marks.some(({ spec }) => spec.orient === "y")
      ? [box.y1 - box.y0, box.x1 - box.x0]
      : [box.x1 - box.x0, box.y1 - box.y0];
    return across > 0.05 && along <= 0.05 && beyond(box, box.plot) > 0;
  });
  // No bar covers another, but along a number or time axis a stack stands
  // in a group at least LEAST_BAR pixels across, so stacks of positions
  // closer than that overlap their neighbours, and only those.
  const stacked = marks.some(({ spec }) => spec.type === "bar" && stacks(spec));
  const along = marks.some(({ spec }) => spec.orient === "y") ? "y" : "x";
  const numbered = marks.flatMap(({ spec, table }) => {
    const position = fieldOf(spec, along);
    return spec.type === "bar" && position !== undefined && !categorical(table, position)
      ? [position]
      : [];
  });
  // Where the places stand, and the places each bar may stand for: read
  // only once two bars overlap, since it takes a drawing of its own.
  let placing: { places: number[]; where: number[][] } | undefined;
  const placed = () => {
    if (placing !== undefined) return placing;
    const places =
      (numbered.length > 0 ? positionPixels(options, result, numbered, along) : undefined) ?? [];
    // A position's group is 80% as wide as the smallest gap between places,
    // at most 64 pixels and at least LEAST_BAR: the places whose group holds
    // a bar are those it may stand for.
    const gaps = places.slice(1).map((place, index) => Math.abs(place - (places[index] ?? 0)));
    const group = Math.min(
      64,
      Math.max(LEAST_BAR, 0.8 * Math.min(Number.POSITIVE_INFINITY, ...gaps)),
    );
    const where = boxes.map((box) => {
      const [from, to] = along === "x" ? [box.x0, box.x1] : [box.y0, box.y1];
      return places.flatMap((place, index) =>
        from >= place - group / 2 - ROUNDING && to <= place + group / 2 + ROUNDING ? [index] : [],
      );
    });
    placing = { places, where };
    return placing;
  };
  for (const [index, box] of boxes.entries()) {
    for (const [offset, other] of boxes.slice(index + 1).entries()) {
      const thinner = Math.min(
        box.x1 - box.x0,
        box.y1 - box.y0,
        other.x1 - other.x0,
        other.y1 - other.y0,
      );
      // Bars side by side meet within rounding: up to a pixel, and for bars
      // under two pixels thick, the tenth of one Herceg writes.
      if (overlapDepth(box, other) <= Math.max(PRECISION, Math.min(TOUCHING, thinner / 2)) + 1e-6) {
        continue;
      }
      const { places, where } = placed();
      const own = where[index] ?? [];
      const theirs = where[index + 1 + offset] ?? [];
      // Allowed where stacks stand for two places closer than a group's
      // least width: neighbours, in Herceg's words, however many lie between.
      const neighbours =
        stacked &&
        own.some((a) =>
          theirs.some(
            (b) => a !== b && Math.abs((places[a] ?? 0) - (places[b] ?? 0)) < LEAST_BAR + ROUNDING,
          ),
        );
      if (neighbours) continue;
      faults.push(
        own.some((a) => theirs.includes(a))
          ? "two bars of one place are drawn over each other"
          : "two bars are drawn over each other",
      );
      return faults;
    }
  }
  // No bar passes the plot's edge along its places; along the value axis
  // only where an end set for the axis cuts it off.
  const crosswise = (box: (typeof boxes)[number]) =>
    along === "x"
      ? box.x0 < box.plot.x0 - ROUNDING || box.x1 > box.plot.x1 + ROUNDING
      : box.y0 < box.plot.y0 - ROUNDING || box.y1 > box.plot.y1 + ROUNDING;
  const outside = boxes.filter(crosswise);
  if (outside.length > 0) {
    faults.push(`${outside.length} bars pass the plot's edge beside their places`);
  }
  const past = boxes.filter((box) => !crosswise(box) && beyond(box, box.plot) > 0);
  if (past.length > 0 && !cutOff) {
    faults.push(`${past.length} bars pass the plot's edge, and no issue says so`);
  }
  // The bars of each side of the value axis, told apart by their colors where both are drawn.
  const horizontal = marks.some(({ spec }) => spec.orient === "y");
  const sides = new Map<AxisSide, DataMark[]>();
  for (const mark of marks) {
    const side = horizontal ? "x" : valueSide(mark.spec.axis, options);
    sides.set(side, [...(sides.get(side) ?? []), mark]);
  }
  for (const [side, own] of sides) {
    const colors = new Set(own.flatMap((mark) => [...colorsOf(mark, options)]));
    const ofSide = (list: readonly Box[]) =>
      sides.size === 1 ? list : list.filter((box) => colors.has(box.fill.toLowerCase()));
    const mine = ofSide(boxes);
    const lengths = barValues(read, mine, own, side, options, result);
    faults.push(...lengths);
    // Each row's bar where the axis names its place, once the lengths are the values'.
    if (lengths.length === 0) {
      faults.push(
        ...barPlaces(read, [...mine, ...ofSide(hidden)], own, side, options, result, naming),
      );
    }
  }
  return faults;
}

/**
 * Each row's bar in its band: the band the axis names for its place
 * (`barsByPlace`), reaching from where it starts to where it ends along the
 * value axis (a stack's layers in legend order), in its series' color,
 * each read as far as the plot shows it: one the plot shows nothing of
 * stands in its band as a line of no length past the plot's edge. Bars too
 * short by their values to see are not looked for.
 */
function barPlaces(
  read: DrawingRead,
  boxes: readonly Box[],
  marks: readonly DataMark[],
  side: AxisSide,
  options: ChartConfig,
  result: ResultSet,
  naming: Naming,
): string[] {
  const map = axisMap(read, side);
  const first = marks[0];
  if (map === undefined || first === undefined || marks.some(({ spec }) => spec.type !== "bar")) {
    return [];
  }
  const horizontal = side === "x";
  const unit = Math.abs(map(ROUNDING) - map(0));
  const tolerance = (value: number) => unit * 2 + Math.abs(value) * 0.005;
  const placed = marks
    .flatMap((mark) => placedOf(mark, options, result))
    .filter((own) => own.high - own.low >= unit * 2);
  const keys = new Set(placed.map((own) => own.at));
  // Along a number or time axis, where each place stands, read from a rule
  // drawn at it.
  const along = horizontal ? "y" : "x";
  const position = fieldOf(first.spec, along);
  const numbered = position !== undefined && !categorical(first.table, position);
  const pixels = numbered ? placePixels(options, result, position, along) : undefined;
  const slots = marks.reduce((sum, mark) => sum + slotsOf(mark), 0);
  const byPlace = barsByPlace(boxes, read, first, options, keys, naming, pixels, slots);
  // Bands that cannot be told apart are counted by the lengths above.
  if (byPlace === undefined) return [];
  // A bar is read as far as the plot shows it: past its edges, where an
  // end set for the axis cuts it off, the ticks read it ever less exactly.
  const plot = boxes[0]?.plot;
  if (plot === undefined) return [];
  const [seenFrom, seenTo] = (
    horizontal ? [map(plot.x0), map(plot.x1)] : [map(plot.y1), map(plot.y0)]
  ).sort((a, b) => a - b) as [number, number];
  const seen = (value: number) => Math.min(seenTo, Math.max(seenFrom, value));
  const reach = (box: Box) => {
    const [a, b] = horizontal ? [map(box.x0), map(box.x1)] : [map(box.y1), map(box.y0)];
    return { low: seen(Math.min(a, b)), high: seen(Math.max(a, b)), fill: box.fill.toLowerCase() };
  };
  const unfound = (colored: boolean) => {
    let count = 0;
    for (const key of keys) {
      const drawn = (byPlace.get(key) ?? []).map(reach);
      for (const own of placed.filter((each) => each.at === key)) {
        const at = drawn.findIndex(
          (bar) =>
            (!colored || own.color === undefined || bar.fill === own.color) &&
            Math.abs(bar.low - seen(own.low)) <= tolerance(seen(own.low)) &&
            Math.abs(bar.high - seen(own.high)) <= tolerance(seen(own.high)),
        );
        if (at < 0) count++;
        else drawn.splice(at, 1);
      }
    }
    return count;
  };
  const astray = unfound(false);
  if (astray > 0) {
    return [`${astray} of ${placed.length} bars stand where the axis names another row`];
  }
  const recolored = unfound(true);
  return recolored > 0
    ? [`${recolored} of ${placed.length} bars are drawn in another color than their series'`]
    : [];
}

/**
 * The lengths the rows hand a histogram's bins, in the value axis' units;
 * `summed` where only their sum is known: a histogram of an approximate
 * count of bins, whose edges Herceg chooses. A bar mark's lengths are its
 * rows' reaches (`placedOf`).
 */
function barLengths(
  marks: readonly DataMark[],
  result: ResultSet,
): { lengths: number[]; summed: boolean } {
  const lengths: number[] = [];
  let summed = false;
  for (const mark of marks) {
    const { spec } = mark;
    if (spec.type !== "bar") {
      const x = fieldOf(spec, "x");
      const weight = fieldOf(spec, "weight");
      if (x === undefined) continue;
      // A bin is one bar of its rows: the result's rows of one bin value
      // summed, or, for raw values, Herceg's bins of them.
      const at = numbersOf(result, x);
      const weights = weight === undefined ? undefined : numbersOf(result, weight);
      const bins =
        spec.bins !== null && typeof spec.bins === "object"
          ? (spec.bins as { step?: unknown; start?: unknown })
          : {};
      const step = typeof bins.step === "number" ? bins.step : 0;
      const start = typeof bins.start === "number" ? bins.start : 0;
      if (step === 0) summed = true;
      const totals = new Map<number, number>();
      for (let row = 0; row < result.rowCount; row++) {
        const value = at[row] ?? Number.NaN;
        const own = weights === undefined ? 1 : (weights[row] ?? Number.NaN);
        if (!Number.isFinite(value) || !Number.isFinite(own) || own < 0) continue;
        const bin = step > 0 ? Math.floor((value - start) / step + 1e-9) : value;
        totals.set(bin, (totals.get(bin) ?? 0) + own);
      }
      lengths.push(...totals.values());
    }
  }
  return { lengths, summed };
}

/**
 * Places' pixels on a linear axis past the tenth of a pixel SVG writes a
 * rule's: the line through every place read, where each lies within that
 * rounding of it; else the pixels as read. A column's edge a place's pixel
 * reads at is then on the side Herceg's arithmetic puts it.
 */
function exactPixels(read: ReadonlyMap<string, number>): Map<string, number> {
  const points = [...read].map(([key, pixel]) => ({ key, value: Number(key), pixel }));
  if (points.length < 3 || points.some((point) => !Number.isFinite(point.value))) {
    return new Map(read);
  }
  const n = points.length;
  const meanValue = points.reduce((sum, point) => sum + point.value, 0) / n;
  const meanPixel = points.reduce((sum, point) => sum + point.pixel, 0) / n;
  let spread = 0;
  let together = 0;
  for (const point of points) {
    spread += (point.value - meanValue) ** 2;
    together += (point.value - meanValue) * (point.pixel - meanPixel);
  }
  if (spread === 0) return new Map(read);
  const slope = together / spread;
  const fitted = points.map((point) => ({
    ...point,
    at: meanPixel + slope * (point.value - meanValue),
  }));
  // Each read is within a twentieth of a pixel of the true place, and the
  // line a little more of it: a curve (a logarithmic axis) is far more.
  return fitted.every((point) => Math.abs(point.at - point.pixel) <= 0.075)
    ? new Map(fitted.map((point) => [point.key, point.at]))
    : new Map(read);
}

/**
 * What unstacked bars along a number or time axis draw where places crowd
 * (`crowdedColumn`): in each column, each series' lane reaches from zero
 * to the nearest end of its rows there, then, lighter, on to the farthest,
 * on each side of zero (Herceg's guide, "Marks", Bars); a place standing
 * apart, its own bar. Undefined where no column holds two places.
 */
function laneSpans(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  horizontal: boolean,
): { low: number; high: number }[] | undefined {
  const first = marks[0];
  const plot = read.plots[0];
  if (first === undefined || plot === undefined || marks.some(({ spec }) => stacks(spec))) {
    return undefined;
  }
  const along = horizontal ? "y" : "x";
  const position = fieldOf(first.spec, along);
  if (position === undefined || categorical(first.table, position)) return undefined;
  const probed = placePixels(options, result, position, along);
  if (probed === undefined) return undefined;
  const pixels = exactPixels(probed);
  const slots = marks.reduce((sum, mark) => sum + slotsOf(mark), 0);
  const columnOf = crowdedColumn(
    [...pixels.values()],
    slots,
    horizontal ? plot.y0 : plot.x0,
    horizontal ? plot.y1 : plot.x1,
  );
  // Bars rise from zero, also where an end set for the value axis leaves
  // zero out of view: a lane's ends are measured from there.
  const root = 0;
  const lanes = new Map<string, { near: number; far: number; sign: number }>();
  const out: { low: number; high: number }[] = [];
  let shared = false;
  marks.forEach((mark, index) => {
    const series = seriesField(mark.spec);
    for (const own of placedOf(mark, options, result)) {
      const pixel = pixels.get(own.at);
      const column = pixel === undefined ? undefined : columnOf(pixel)?.column;
      if (column === undefined) {
        out.push(own);
        continue;
      }
      const key = series === undefined ? "" : keyOf(rowValue(result, series, own.row));
      // A bar at its root is on the side its tip does not pass the root in
      // pixels: with the values up a page, those that run right of it.
      const sign = own.value > root || (own.value === root && !horizontal) ? 1 : -1;
      const lane = JSON.stringify([column, index, own.field, key, sign]);
      const size = Math.abs(own.value - root);
      const found = lanes.get(lane);
      if (found === undefined) lanes.set(lane, { near: size, far: size, sign });
      else {
        shared = true;
        found.near = Math.min(found.near, size);
        found.far = Math.max(found.far, size);
      }
    }
  });
  if (!shared) return undefined;
  for (const { near, far, sign } of lanes.values()) {
    const span = (from: number, to: number) =>
      sign > 0 ? { low: root + from, high: root + to } : { low: root - to, high: root - from };
    out.push(span(0, near));
    if (far > near) out.push(span(near, far));
  }
  return out;
}

function barValues(
  read: DrawingRead,
  boxes: readonly { x0: number; y0: number; x1: number; y1: number; plot: Rect }[],
  marks: readonly DataMark[],
  side: AxisSide,
  options: ChartConfig,
  result: ResultSet,
): string[] {
  const map = axisMap(read, side);
  const { lengths: binned, summed } = barLengths(marks, result);
  const plot = boxes[0]?.plot ?? read.plots[0];
  if (map === undefined || plot === undefined) {
    const expected = [
      ...binned,
      ...marks
        .filter(({ spec }) => spec.type === "bar")
        .flatMap((mark) => placedOf(mark, options, result))
        .filter((own) => own.value !== 0),
    ];
    // No ticks to read lengths by: the count alone.
    return boxes.length === 0 && expected.length > 0
      ? [`no bar is drawn for ${expected.length} values`]
      : [];
  }
  const horizontal = side === "x";
  // A bar is read as far as the plot shows it (see `barPlaces`).
  const [seenFrom, seenTo] = (
    horizontal ? [map(plot.x0), map(plot.x1)] : [map(plot.y1), map(plot.y0)]
  ).sort((a, b) => a - b) as [number, number];
  const seen = (value: number) => Math.min(seenTo, Math.max(seenFrom, value));
  const length = (box: (typeof boxes)[number]) =>
    horizontal
      ? Math.abs(seen(map(box.x1)) - seen(map(box.x0)))
      : Math.abs(seen(map(box.y0)) - seen(map(box.y1)));
  const unit = Math.abs(map(ROUNDING) - map(0));
  const lengthsOf = (spans: readonly { low: number; high: number }[]) =>
    [...binned, ...spans.map((own) => seen(own.high) - seen(own.low))].filter((value) => value > 0);
  const bars = marks.filter(({ spec }) => spec.type === "bar");
  // Crowded places sharing a column are drawn as one lane a series.
  const expected = lengthsOf(
    laneSpans(read, bars, options, result, horizontal) ??
      bars.flatMap((mark) => placedOf(mark, options, result)),
  );
  // Bars shorter than Herceg's rounding may or may not show.
  const visible = expected.filter((value) => value >= unit);
  const doubtful = expected.length - visible.length;
  if (summed) {
    // Bins Herceg chooses: no more bars than values, of the rows' whole length.
    const drawnWhole = boxes.reduce((sum, box) => sum + length(box), 0);
    const whole = expected.reduce((sum, value) => sum + value, 0);
    if (boxes.length > expected.length) {
      return [`${boxes.length} bars are drawn for ${expected.length} values`];
    }
    return Math.abs(drawnWhole - whole) > unit * 2 * boxes.length + whole * 0.005
      ? [`bars ${short(drawnWhole)} long in all are drawn for values of ${short(whole)}`]
      : [];
  }
  // A box wholly past the plot is not seen, nor one past it but for a
  // pixel's rounding (a stack's segment ending where the axis starts).
  const drawn = boxes.map(length).filter((value) => value > unit / 2);
  if (drawn.length < visible.length || drawn.length > visible.length + doubtful) {
    return [`${drawn.length} bars are drawn for ${visible.length} values`];
  }
  const { drawn: extra, expected: missing } = unmatched(
    drawn,
    expected,
    (value) => unit * 2 + Math.abs(value) * 0.005,
  );
  const faults: string[] = [];
  // The matching is as large as can be, but which values it leaves out is
  // its own choice: values are lost past the doubtful ones it may leave.
  const lost = missing.length - doubtful;
  if (lost > 0) {
    const shown = missing.filter((value) => value >= unit);
    faults.push(
      `${lost} values have no bar of their length (${shown.slice(0, 3).map(short).join(", ")}); ` +
        `bars stand for ${extra.slice(0, 3).map(short).join(", ") || "nothing else"}`,
    );
  }
  return faults;
}

// Lines.

/** The points of the runs drawn in some colors: each run's points, a dot as one point. */
function runPoints(
  read: DrawingRead,
  colors: ReadonlySet<string> | undefined,
): { points: [number, number][]; plot: Rect; stroke: string }[] {
  return read.runs
    .filter((run) => colors === undefined || colors.has(run.stroke.toLowerCase()))
    .map((run) => {
      const points: [number, number][] = [];
      for (const point of run.points) {
        const last = points.at(-1);
        if (last && Math.abs(last[0] - point[0]) < 0.3 && Math.abs(last[1] - point[1]) < 0.3) {
          continue;
        }
        points.push(point);
      }
      return { points, plot: run.plot, stroke: run.stroke };
    });
}

function lineFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  cutOff: boolean,
): string[] {
  const faults: string[] = [];
  for (const mark of marks) {
    const { spec, table, info } = mark;
    const stepped = typeof spec.curve === "string" && spec.curve.startsWith("step");
    // Its own runs, told from other lines' and from areas' outlines by color.
    const runs = runPoints(read, ownColors(mark, options));
    const side = valueSide(mark.spec.axis, options);
    const log = side === "left" && logAxis(options, "y");
    const map = axisMap(read, side, log);
    let past = 0;
    for (const run of runs) {
      for (let index = 1; index < run.points.length; index++) {
        const [x] = run.points[index] ?? [0, 0];
        const [before] = run.points[index - 1] ?? [0, 0];
        if (x < before - ROUNDING) {
          faults.push("a line runs back along its axis: rows are drawn out of the axis' order");
          return faults;
        }
      }
      for (const [, y] of run.points) {
        if (y < run.plot.y0 - ROUNDING || y > run.plot.y1 + ROUNDING) past++;
      }
    }
    if (past > 0 && !cutOff) {
      faults.push(`${past} points pass the plot's edge, and no issue says so`);
    }
    const { position, values } = alongOf(spec);
    // Each row's value, in its series' color, and a point at zero for each
    // measure of a row filled in for a missing period, which stands for no row.
    const expected = placedOf(mark, options, result)
      .filter((own) => !log || own.value > 0)
      .map((own) => ({ value: own.value, color: own.color }));
    expected.push(...filledPoints(mark, options));
    const points = runs.flatMap((run) => run.points);
    if (expected.length > 0 && points.length === 0) {
      faults.push(`no line is drawn for ${expected.length} values`);
      continue;
    }
    if (map === undefined) continue;
    // Herceg reduces a line to its plot's pixels: past one point a pixel,
    // each point drawn is a value, but not every value has a point.
    const plot = runs[0]?.plot;
    const reduced = plot !== undefined && expected.length > (plot.x1 - plot.x0) / 2;
    const unit = Math.abs(map(ROUNDING) - map(0));
    const tolerance = (value: number) => unit * 2 + Math.abs(value) * 0.005;
    // Each series' line, told by its color, against its own rows' values.
    const byColor = expected.every((own) => own.color !== undefined);
    const colors = new Set(byColor ? expected.map((own) => own.color) : [undefined]);
    for (const color of colors) {
      const drawn = runs
        .filter((run) => color === undefined || run.stroke.toLowerCase() === color)
        .flatMap((run) => run.points.map(([, y]) => map(y)));
      const own = expected.filter((each) => color === undefined || each.color === color);
      const { drawn: extra, expected: missing } = unmatched(
        drawn,
        own.map((each) => each.value),
        tolerance,
      );
      const of = color === undefined ? "the line" : `the line of ${color}`;
      if (missing.length > 0 && !reduced) {
        faults.push(
          `${missing.length} values have no point on ${of} (${missing.slice(0, 3).map(short).join(", ")})`,
        );
      } else if (extra.length > 0 && !stepped) {
        faults.push(
          `${extra.length} points of ${of} stand for no value (${extra.slice(0, 3).map(short).join(", ")})`,
        );
      }
    }
    const filled = info.filled ? info.filled.reduce((sum, flag) => sum + flag, 0) : 0;
    // Along a number or time axis, each line's values follow the axis' order.
    if (position !== undefined && !categorical(table, position) && filled === 0) {
      const order = lineOrder(mark, result);
      const series = fieldOf(spec, "series");
      if (order && series === undefined && values.length === 1 && !stepped && !reduced) {
        const sequence = [...points].sort((a, b) => a[0] - b[0]).map(([, y]) => map(y));
        const wrong = order.findIndex(
          (value, index) => Math.abs((sequence[index] ?? Number.NaN) - value) > tolerance(value),
        );
        if (wrong >= 0 && sequence.length === order.length) {
          faults.push("the line's values follow another order than the rows' along the axis");
        }
      }
    }
  }
  return faults;
}

/**
 * The points a mark draws for rows its drawing filled in for missing
 * periods (`MarkInfo.filled`): zero for each measure, in its series' color.
 */
function filledPoints(
  { spec, table, info }: DataMark,
  options: ChartConfig,
): { value: number; color: string | undefined }[] {
  if (!info.filled) return [];
  const series = fieldOf(spec, "series");
  const { map } = colorScaleOf(options);
  const colorFor = (key: string) =>
    typeof spec.color === "string" ? spec.color.toLowerCase() : map.get(key);
  const paired = pairedBy(spec) === "pair";
  const out: { value: number; color: string | undefined }[] = [];
  const names = series === undefined ? undefined : table.categories(series);
  for (let row = 0; row < info.filled.length; row++) {
    if (!info.filled[row]) continue;
    for (const field of alongOf(spec).values) {
      const value = names ? (names.dictionary[names.codes[row] ?? -1] ?? "") : field;
      const key = names && paired ? pairKey(field, value) : value;
      out.push({ value: 0, color: colorFor(key) });
    }
  }
  return out;
}

/** A single line's values in its axis' order, from the result. */
function lineOrder(mark: DataMark, result: ResultSet): number[] | undefined {
  const { position, values } = alongOf(mark.spec);
  const name = values[0];
  if (position === undefined || name === undefined) return undefined;
  const placed = placedRows(mark, result, [{ field: position }]);
  const at = numbersOf(result, position);
  const own = numbersOf(result, name);
  const rows: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    if (placed[row] && Number.isFinite(own[row] ?? Number.NaN)) rows.push(row);
  }
  rows.sort((a, b) => (at[a] ?? 0) - (at[b] ?? 0));
  return rows.map((row) => own[row] ?? Number.NaN);
}

/**
 * Faults of pairs a color scale does not name by their parts: Herceg
 * colors a pair by its measure and its series value (`{ field, value }`),
 * and text there is a category, which colors no pair, so two pairs whose
 * written names are one ("a" with "b, c") stay apart. Each pair the
 * result holds is in the scale by its parts.
 */
function pairScaleFaults(
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
): string[] {
  const { map } = colorScaleOf(options);
  const faults: string[] = [];
  for (const { spec } of marks) {
    const series = seriesField(spec);
    if (pairedBy(spec) !== "pair" || series === undefined) continue;
    const pairs = valueFields(spec).flatMap((field) =>
      keysInOrder(result, series).map((key) => pairKey(field, key)),
    );
    const unnamed = pairs.filter((pair) => !map.has(pair));
    if (unnamed.length > 0) {
      faults.push(
        `${unnamed.length} pairs of ${String(spec.id)} are not in its color scale by their parts`,
      );
    }
  }
  return faults;
}

// Areas.

/**
 * The colors of each value field's pairs where a mark stacks pairs: each
 * measure's stack stands apart, by the suite's own rule for pairs, and a
 * pair's color is looked up as Herceg names it, by its measure and its
 * series value as the result holds it ("revenue, North"); undefined where
 * the mark stacks no pairs.
 */
function stacksApart(
  spec: Spec,
  options: ChartConfig,
  result: ResultSet,
): Set<string>[] | undefined {
  const stacked = spec.stack !== undefined && spec.stack !== false && spec.stack !== null;
  const series = seriesField(spec);
  if (!stacked || pairedBy(spec) === undefined || series === undefined) return undefined;
  const { map } = colorScaleOf(options);
  const keys = keysInOrder(result, series);
  return valueFields(spec).map(
    (field) => new Set(keys.flatMap((key) => map.get(pairKey(field, key)) ?? [])),
  );
}

function areaFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  cutOff: boolean,
  noBars: boolean,
): string[] {
  const faults: string[] = [];
  for (const mark of marks) {
    const { spec } = mark;
    const colors = ownColors(mark, options);
    // An area of two places with level edges is drawn as a box; where no
    // bars are drawn, every box is such an area.
    const boxes = noBars
      ? read.boxes.map((box) => ({
          points: [
            [box.x0, box.y0],
            [box.x1, box.y0],
            [box.x1, box.y1],
            [box.x0, box.y1],
          ] as [number, number][],
          fill: box.fill,
          plot: box.plot,
        }))
      : [];
    const polygons = [...read.polygons, ...boxes].filter(
      (polygon) => colors === undefined || colors.has(polygon.fill.toLowerCase()),
    );
    const map = axisMap(read, valueSide(mark.spec.axis, options));
    const plot = read.plots[0];
    if (map === undefined || plot === undefined) continue;
    // An area is read as far as the plot shows it: Herceg draws it from
    // zero, or from the axis' start where zero is not on the axis, and a
    // set end cuts it off.
    const [seenFrom, seenTo] = [map(plot.y1), map(plot.y0)].sort((a, b) => a - b) as [
      number,
      number,
    ];
    const seen = (value: number) => Math.min(seenTo, Math.max(seenFrom, value));
    // Each row's thickness (a share, stacked to 100%), in its series' color.
    const expected = placedOf(mark, options, result)
      .map((own) => ({ value: seen(own.high) - seen(own.low), color: own.color }))
      .filter((own) => own.value !== 0);
    const unit = Math.abs(map(ROUNDING) - map(0));
    // Each area's thickness at each place it has, in its color.
    const drawn: { value: number; color: string }[] = [];
    const outside = polygons.some((polygon) =>
      polygon.points.some(
        ([, y]) => y < polygon.plot.y0 - ROUNDING || y > polygon.plot.y1 + ROUNDING,
      ),
    );
    if (outside && !cutOff) faults.push("an area passes the plot's edge, and no issue says so");
    for (const polygon of polygons) {
      for (const [, top, bottom] of edgesOf(polygon.points)) {
        drawn.push({
          value: Math.abs(seen(map(top)) - seen(map(bottom))),
          color: polygon.fill.toLowerCase(),
        });
      }
    }
    // A place alone between gaps: a mark at its layer's top, standing on
    // the layer beneath, which may be another's mark or an area's edge.
    const alone = runPoints(read, colors).filter((run) => run.points.length === 1);
    const edgesAt = (x: number, among?: ReadonlySet<string>): number[] =>
      polygons
        .filter((polygon) => among === undefined || among.has(polygon.fill.toLowerCase()))
        .flatMap((polygon) =>
          edgesOf(polygon.points)
            .filter(([at]) => Math.abs(at - x) < 0.5)
            .flatMap(([, top, bottom]) => [map(top), map(bottom)]),
        );
    // Pairs stacked: each value field's layers stand on a stack of their
    // own, told by the pairs' colors.
    const stacks = stacksApart(spec, options, result);
    const tops = new Map<number, { value: number; color: string }[]>();
    for (const run of alone) {
      const [x, y] = run.points[0] ?? [0, 0];
      const key = Math.round(x * 2) / 2;
      tops.set(key, [...(tops.get(key) ?? []), { value: map(y), color: run.stroke.toLowerCase() }]);
    }
    const stacked = spec.stack !== undefined && spec.stack !== false;
    for (const [x, values] of tops) {
      if (!stacked) {
        drawn.push(
          ...values.map((own) => ({ ...own, value: Math.abs(seen(own.value) - seen(0)) })),
        );
        continue;
      }
      // Layers stand on one another as drawn, past the plot's edges too;
      // each is read as far as the plot shows it.
      for (const among of stacks ?? [undefined]) {
        const own = values.filter((each) => among === undefined || among.has(each.color));
        const bounds = [0, ...own.map((each) => each.value), ...edgesAt(x, among)];
        for (const { value, color } of own) {
          // The nearest bound between it and zero.
          const base = bounds
            .filter((bound) =>
              value >= 0 ? bound >= 0 && bound < value : bound <= 0 && bound > value,
            )
            .reduce((best, bound) => (Math.abs(bound) > Math.abs(best) ? bound : best), 0);
          drawn.push({ value: Math.abs(seen(value) - seen(base)), color });
        }
      }
    }
    const reduced = expected.length > (plot.x1 - plot.x0) / 2;
    const stepped = typeof spec.curve === "string" && spec.curve.startsWith("step");
    // Herceg writes an area's points to a tenth of a pixel: a thickness is
    // read within three tenths. Under a pixel, a value may be drawn as no
    // area at all, and a near miss there is let be.
    const thin = unit * 2;
    // Each series' area, told by its color, against its own rows' values.
    const byColor = expected.every((own) => own.color !== undefined);
    const groups = new Set(byColor ? expected.map((own) => own.color) : [undefined]);
    for (const color of groups) {
      // An area of no thickness at a place (a layer an axis' end cuts
      // away) stands for nothing, as a value of none is not looked for.
      const { drawn: extras, expected: missing } = unmatched(
        drawn
          .filter((own) => (color === undefined || own.color === color) && own.value !== 0)
          .map((own) => own.value),
        expected
          .filter((own) => color === undefined || own.color === color)
          .map((own) => own.value),
        (value) => unit * 0.6 + Math.abs(value) * 0.005,
      );
      // Values too thin to see may be left out; the matching chooses which.
      const doubtful = expected.filter(
        (own) => (color === undefined || own.color === color) && own.value < thin,
      ).length;
      const lost = missing.length - doubtful > 0 ? missing.filter((value) => value >= thin) : [];
      const extra = extras.filter((value) => value >= thin);
      const of = color === undefined ? "" : ` of ${color}`;
      if (lost.length > 0 && !reduced) {
        faults.push(
          `${lost.length} values have no area${of} of their thickness (${lost.slice(0, 3).map(short).join(", ")})`,
        );
      } else if (extra.length > 0 && !stepped) {
        faults.push(
          `areas${of} are drawn ${extra.slice(0, 3).map(short).join(", ")} thick, standing for no value`,
        );
      }
    }
  }
  return faults;
}

/**
 * An area's polygon read as its two edges: its points left to right, then
 * back right to left (the right end upright between them). At each place
 * of the upper edge, the edge's height there and the lower edge's, which
 * runs straight between its own places.
 */
function edgesOf(points: readonly [number, number][]): [number, number, number][] {
  let turn = 0;
  while (
    turn + 1 < points.length &&
    (points[turn + 1]?.[0] ?? 0) > (points[turn]?.[0] ?? 0) + 0.05
  ) {
    turn++;
  }
  const upper = points.slice(0, turn + 1);
  const lower = points.slice(turn + 1).reverse();
  if (lower.length === 0) return [];
  const at = (x: number): number => {
    const first = lower[0] ?? [0, 0];
    if (x <= first[0]) return first[1];
    for (let index = 1; index < lower.length; index++) {
      const [x1, y1] = lower[index] ?? [0, 0];
      const [x0, y0] = lower[index - 1] ?? [0, 0];
      // At a point of the edge, its own place: interpolated, a point far
      // past the plot at the other end would round it away.
      if (x <= x1 + 0.05) {
        return x1 === x0 || x >= x1 - 0.05 ? y1 : y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
      }
    }
    return lower.at(-1)?.[1] ?? first[1];
  };
  const out: [number, number, number][] = [];
  const seen = new Set<number>();
  for (const [x, y] of upper) {
    const key = Math.round(x * 2);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([x, y, at(x)]);
  }
  return out;
}

// Candles.

/**
 * Candles and price bars. Each candle has an upright line at its middle (a
 * wick, in pieces above and below a hollow body, or a bar's stem); its
 * level edges are a filled body's top and bottom, a hollow body's level
 * sides, or a bar's ticks, left at the open and right at the close.
 */
/**
 * Each step of a waterfall, left to right, against the suite's own running
 * total (Herceg's guide, "Marks", Waterfalls) along the result's rows in
 * their order, each of the role the suite reads for it (`waterfallRoles`):
 * a relative step's body from the total before it to the total after it,
 * an absolute one's from zero to its amount, a total's from zero to the
 * total so far. A step with no amount is not drawn, and its total is
 * carried past it; a step that changes nothing is a pixel thick.
 */
function waterfallFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  stored: StoredSettings,
  issues: readonly DrawingIssue[],
): string[] {
  const map = axisMap(read, "left");
  const plot = read.plots[0];
  if (map === undefined || plot === undefined) return [];
  const faults: string[] = [];
  for (const { spec } of marks) {
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    if (x === undefined || y === undefined) continue;
    const { roles, added } = waterfallRoles(spec, result, stored);
    const expected: { low: number; high: number }[] = [];
    let total = 0;
    // A balance that follows steps and is not what they add up to: each
    // is drawn as the row gives it, and said.
    let unbalanced = 0;
    for (let row = 0; row < result.rowCount; row++) {
      const role = roles[row];
      const amount = rowValue(result, y, row);
      if (role === "total") {
        expected.push({ low: Math.min(0, total), high: Math.max(0, total) });
        continue;
      }
      if (typeof amount !== "number" || !Number.isFinite(amount) || role === undefined) continue;
      if (role === "absolute" && expected.length > 0) {
        if (Math.abs(amount - total) > 1e-9 * Math.max(1, Math.abs(amount))) unbalanced++;
      }
      const before = role === "absolute" ? 0 : total;
      total = role === "absolute" ? amount : total + amount;
      expected.push({ low: Math.min(before, total), high: Math.max(before, total) });
    }
    const said = issues.filter((issue) => issue.reason === "unbalanced").length;
    if (said !== unbalanced) {
      faults.push(
        `${unbalanced} balances are not what the steps before them add up to, and ${said} are said`,
      );
    }
    if (added) expected.push({ low: Math.min(0, total), high: Math.max(0, total) });
    const bodies = read.boxes
      .filter((box) => box.x0 >= plot.x0 - ROUNDING && box.x1 <= plot.x1 + ROUNDING)
      .sort((a, b) => a.x0 - b.x0);
    if (bodies.length !== expected.length) {
      faults.push(`${bodies.length} steps are drawn for ${expected.length} steps of the rows`);
      continue;
    }
    const unit = Math.abs(map(ROUNDING) - map(0));
    // A step that changes nothing is drawn a pixel thick.
    const pixel = Math.abs(map(1) - map(0));
    const tolerance = (value: number) => unit * 2 + Math.abs(value) * 0.005;
    const astray = bodies.filter((box, index) => {
      const own = expected[index];
      if (own === undefined) return true;
      const low = Math.min(map(box.y0), map(box.y1));
      const high = Math.max(map(box.y0), map(box.y1));
      return own.high - own.low < pixel
        ? Math.abs((low + high) / 2 - own.low) > pixel + tolerance(own.low)
        : Math.abs(low - own.low) > tolerance(own.low) ||
            Math.abs(high - own.high) > tolerance(own.high);
    });
    if (astray.length > 0) {
      faults.push(
        `${astray.length} of ${bodies.length} steps do not reach from the total before them to the total after them`,
      );
    }
  }
  return faults;
}

function candleFaults(read: DrawingRead, marks: readonly DataMark[], result: ResultSet): string[] {
  const map = axisMap(read, "left");
  if (map === undefined) return [];
  const faults: string[] = [];
  for (const mark of marks) {
    const { spec } = mark;
    const [x, open, high, low, close] = ["x", "open", "high", "low", "close"].map((key) =>
      fieldOf(spec, key),
    );
    if (!x || !open || !high || !low || !close) continue;
    const prices = [open, high, low, close].map((name) => numbersOf(result, name));
    const times = numbersOf(result, x);
    const placed = placedRows(mark, result, [{ field: x }]);
    // A candle stands for a row of four prices, its open and close between
    // its low and its high; any other row is one the issues must count.
    const expected: { at: number; prices: number[] }[] = [];
    for (let row = 0; row < result.rowCount; row++) {
      const own = prices.map((column) => column[row] ?? Number.NaN);
      const [o = 0, h = 0, l = 0, c = 0] = own;
      const ordered = l <= Math.min(o, c) && Math.max(o, c) <= h;
      if (placed[row] && own.every(Number.isFinite) && ordered) {
        expected.push({ at: times[row] ?? 0, prices: own });
      }
    }
    expected.sort((a, b) => a.at - b.at);
    // Upright lines and level ones, from the runs; filled bodies, from the boxes.
    const segments = read.runs.flatMap((run) =>
      run.points.slice(1).map((point, index) => [run.points[index] ?? point, point] as const),
    );
    const upright = segments.filter(([a, b]) => Math.abs(a[0] - b[0]) < 0.05);
    const level = segments.filter(([a, b]) => Math.abs(a[1] - b[1]) < 0.05 && a[0] !== b[0]);
    const middles = [...new Set(upright.map(([a]) => Math.round(a[0] * 10) / 10))].sort(
      (a, b) => a - b,
    );
    // A hollow body's sides are upright too: a candle's middle has a level
    // edge or a filled body on each side of it.
    const centers = middles.filter((at) => {
      const left = level.some(
        ([a, b]) => Math.min(a[0], b[0]) < at - 0.5 && Math.max(a[0], b[0]) >= at - 0.05,
      );
      const right = level.some(
        ([a, b]) => Math.max(a[0], b[0]) > at + 0.5 && Math.min(a[0], b[0]) <= at + 0.05,
      );
      const body = read.boxes.some((box) => box.x0 < at && box.x1 > at);
      return (left && right) || body;
    });
    if (centers.length !== expected.length) {
      faults.push(`${centers.length} candles are drawn for ${expected.length} rows`);
      continue;
    }
    const unit = Math.abs(map(ROUNDING) - map(0)) * 2;
    let wrong = 0;
    centers.forEach((at, index) => {
      const own = expected[index]?.prices ?? [];
      const [o, h, l, c] = own;
      const reach = upright
        .filter(([a]) => Math.abs(a[0] - at) < 0.1)
        .flatMap(([a, b]) => [map(a[1]), map(b[1])]);
      const edges = [
        ...level
          .filter(
            ([a, b]) => Math.min(a[0], b[0]) <= at + 0.05 && Math.max(a[0], b[0]) >= at - 0.05,
          )
          .map(([a]) => map(a[1])),
        ...read.boxes
          .filter((box) => box.x0 < at && box.x1 > at)
          .flatMap((box) => [map(box.y0), map(box.y1)]),
      ];
      const near = (value: number | undefined, drawn: readonly number[]) =>
        value !== undefined &&
        drawn.some((each) => Math.abs(each - value) <= unit + Math.abs(value) * 0.005);
      // It reaches from its low to its high.
      const drawnAt = (value: number | undefined, drawn: number) =>
        value !== undefined && Math.abs(drawn - value) <= unit + Math.abs(value) * 0.005;
      const fits =
        drawnAt(h, Math.max(...reach, ...edges)) &&
        drawnAt(l, Math.min(...reach, ...edges)) &&
        near(o, edges) &&
        near(c, edges);
      if (!fits) wrong++;
    });
    if (wrong > 0) faults.push(`${wrong} candles are not drawn at their four prices`);
  }
  return faults;
}

// Segments.

/** A row of a segment mark, where its ends and its line stand, and the color its series is drawn in. */
interface Spanned {
  row: number;
  /** Its value on the axis of lines. */
  line: string;
  /** Pixels: its ends along x, and the middle of its line. */
  x0: number;
  x1: number;
  /** Whether the result holds no end of it: it is drawn on to the plot's edge, with a head. */
  open: boolean;
  middle: number;
  color: string | undefined;
}

/**
 * Faults of level segments (a timeline's bars, arrows between two
 * numbers), against the table Herceg was handed: `prepared.ts` holds its
 * columns of the result to the result, and what a visualization works out
 * itself (the line a bar stands on) is its own tests'. Each row whose ends
 * are both finite has its box, or its dot and its head (`arrowFaults`).
 * Spans a chart draws itself end where the result's own end is over, and
 * one the result holds no end of goes on to the plot's edge.
 */
function segmentFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
): string[] {
  const plot = read.plots[0];
  if (plot === undefined) return [];
  const faults: string[] = [];
  const { map } = colorScaleOf(options);
  for (const { spec, table } of marks) {
    const [from, to] = placesOf(spec, "x");
    const line = fieldOf(spec, "y");
    const series = seriesField(spec);
    if (from === undefined || to === undefined || line === undefined) {
      faults.push(`${String(spec.id)} is drawn in a way the suite cannot read`);
      continue;
    }
    const starts = table.numbers(from);
    const own = isOwnSpans(spec);
    const end = own ? endColumn(spec, result) : to;
    if (end === undefined || !table.fields().includes(end)) {
      faults.push(`${String(spec.id)} name no one time their bars end at`);
      continue;
    }
    const ends = own
      ? Float64Array.from(table.numbers(end), (value) => overAt(result, end, value))
      : table.numbers(end);
    const open = (row: number) => own && Number.isNaN(ends[row]);
    const rows = Array.from({ length: table.length }, (_, row) => row).filter(
      (row) => Number.isFinite(starts[row]) && (Number.isFinite(ends[row]) || open(row)),
    );
    if (rows.length === 0) continue;
    const values = [
      ...new Set(
        rows.flatMap((row) => [starts[row] ?? 0, open(row) ? [] : (ends[row] ?? 0)].flat()),
      ),
    ].sort((a, b) => a - b);
    const pixels = pixelsOf(options, values, "x");
    if (pixels === undefined) {
      faults.push(`where the ends of ${String(spec.id)} stand cannot be read`);
      continue;
    }
    const at = new Map(values.map((value, index) => [value, pixels[index] ?? 0]));
    // Bands run down in the axis' order, a fifth of a step before, between,
    // and after them (Herceg's guide "Axes and legends", `padding`).
    const { y } = options;
    const domain = y !== undefined && "domain" in y && Array.isArray(y.domain) ? y.domain : [];
    const lines = domain.map(String);
    const step = (plot.y1 - plot.y0) / (lines.length + 0.2);
    const spanned = rows.map((row): Spanned => {
      const key = String(table.value(line, row));
      return {
        row,
        line: key,
        x0: at.get(starts[row] ?? 0) ?? 0,
        x1: open(row) ? plot.x1 : (at.get(ends[row] ?? 0) ?? 0),
        open: open(row),
        middle: plot.y0 + (lines.indexOf(key) + 0.6) * step,
        color:
          typeof spec.color === "string"
            ? spec.color.toLowerCase()
            : series === undefined
              ? undefined
              : map.get(String(table.value(series, row))),
      };
    });
    if (spec.caps === undefined) {
      const thickness = typeof spec.width === "number" ? spec.width : undefined;
      faults.push(...spanFaults(read, plot, own ? visibleSpans(spanned) : spanned, thickness));
    } else {
      faults.push(...arrowFaults(read, plot, spanned));
      faults.push(...lengthFaults(spec, table, options, spanned));
      // A series of the mark's own tells the ways the arrows point apart.
      if (series !== undefined) {
        const ways = new Map<string, Set<number>>();
        for (const { row } of spanned) {
          const key = String(table.value(series, row));
          const way = Math.sign((ends[row] ?? 0) - (starts[row] ?? 0));
          ways.set(key, (ways.get(key) ?? new Set()).add(way));
        }
        const all = [...ways.values()].flatMap((own) => [...own]);
        if (all.length !== ways.size || new Set(all).size !== all.length) {
          faults.push("arrows that point one way are not one series, apart from the others");
        }
      }
    }
  }
  return faults;
}

/** CSS pixels an arrow is long at least, to be seen past its dot, and at most where it is drawn past its end. */
const LEAST_ARROW = 8;
const MOST_LENGTHENED = 16;

/**
 * Faults of where arrows are drawn to: the number each says it ends at, or
 * past it as far as its head takes to be seen, the way it points; one of a
 * number that stayed, where it starts.
 */
function lengthFaults(
  spec: Spec,
  table: HercegTable,
  options: ChartConfig,
  rows: readonly Spanned[],
): string[] {
  const [from = "", to = ""] = fieldsOf(spec, "x");
  const [starts, ends] = [table.numbers(from), table.numbers(to)];
  const values = rows.flatMap(({ row }) => [starts[row] ?? 0, ends[row] ?? 0]);
  const distinct = [...new Set(values)].sort((a, b) => a - b);
  const pixels = pixelsOf(options, distinct, "x");
  if (pixels === undefined) return ["where the ends the arrows name stand cannot be read"];
  const at = new Map(distinct.map((value, index) => [value, pixels[index] ?? 0]));
  let astray = 0;
  let unseen = 0;
  for (const { row, x0, x1 } of rows) {
    const [start, end] = [starts[row] ?? 0, ends[row] ?? 0];
    const way = Math.sign(end - start);
    const [own0, own1] = [at.get(start) ?? 0, at.get(end) ?? 0];
    const long = (x1 - x0) * way;
    const past = Math.abs(x1 - own1) > ROUNDING;
    if (
      Math.abs(x0 - own0) > ROUNDING ||
      (past && !(long > (own1 - own0) * way && long <= MOST_LENGTHENED))
    ) {
      astray++;
    }
    if (way !== 0 && long < LEAST_ARROW) unseen++;
  }
  return [
    ...(astray > 0 ? [`${astray} arrows are not drawn between the numbers they name`] : []),
    ...(unseen > 0 ? [`${unseen} arrows are too short to show the way they point`] : []),
  ];
}

/** CSS pixels a bar drawn by a chart itself is long at least, so a moment is seen. */
const LEAST_SPAN = 3;

/**
 * Where bars a chart draws itself end: as far as it takes to be seen, and a
 * pixel short of one that starts there on their line, so two that touch
 * read as two.
 */
function visibleSpans(rows: readonly Spanned[]): Spanned[] {
  return rows.map((span) => {
    if (span.open) return span;
    const x1 = Math.max(span.x1, span.x0 + LEAST_SPAN);
    const next = Math.min(
      ...rows
        .filter((other) => other.line === span.line && other.x0 > span.x0 && other.x0 >= span.x1)
        .map(({ x0 }) => x0),
    );
    return { ...span, x1: next - 1 > span.x0 ? Math.min(x1, next - 1) : x1 };
  });
}

/** Faults of spans drawn as bars: a box from each row's start to its end, on its line, with a head where it has none. */
function spanFaults(
  read: DrawingRead,
  plot: Rect,
  rows: readonly Spanned[],
  thickness: number | undefined,
): string[] {
  const faults: string[] = [];
  const headed = new Set(headedBars(read));
  const boxes = [...read.boxes, ...headed].filter((box) => beyond(box, plot) < 1);
  const taken = new Set<Box>();
  const onLine = new Map<string, Rect[]>();
  let lost = 0;
  let recolored = 0;
  for (const { line, x0, x1, open, middle, color } of rows) {
    const own = boxes.filter(
      (box) =>
        !taken.has(box) &&
        headed.has(box) === open &&
        Math.abs(box.x0 - x0) <= ROUNDING &&
        Math.abs(box.x1 - x1) <= ROUNDING &&
        Math.abs((box.y0 + box.y1) / 2 - middle) <= 1 &&
        (thickness === undefined || Math.abs(box.y1 - box.y0 - thickness) <= ROUNDING),
    );
    const box = own.find((one) => one.fill.toLowerCase() === color) ?? own[0];
    if (box === undefined) {
      lost++;
      continue;
    }
    taken.add(box);
    if (color !== undefined && box.fill.toLowerCase() !== color) recolored++;
    onLine.set(line, [...(onLine.get(line) ?? []), box]);
  }
  if (lost > 0) faults.push(`${lost} rows have no bar from their start to their end`);
  if (boxes.length > taken.size) {
    faults.push(`${boxes.length - taken.size} bars are drawn that stand for no row`);
  }
  if (recolored > 0) {
    faults.push(`${recolored} rows' bars are drawn in another color than their series'`);
  }
  let covering = 0;
  for (const own of onLine.values()) {
    own.sort((a, b) => a.x0 - b.x0);
    covering += own.filter((box, index) => {
      const next = own[index + 1];
      return next !== undefined && next.x0 < box.x1 - ROUNDING;
    }).length;
  }
  if (covering > 0) faults.push(`${covering} bars are drawn over another on their line`);
  return faults;
}

/**
 * Faults of segments drawn as arrows: a dot where each row starts and a
 * head whose tip is where it ends, on its line and in its color; a row that
 * ends where it starts has its dot alone.
 */
function arrowFaults(read: DrawingRead, plot: Rect, rows: readonly Spanned[]): string[] {
  const faults: string[] = [];
  const dots = read.glyphs.filter((glyph) => glyph.symbol === "circle" && within(glyph, plot));
  // A head: a triangle whose tip stands alone, its two other corners one above the other.
  const heads = read.polygons.flatMap(({ points, fill }) => {
    const corners = points.filter(
      ([x, y], index) => !points.slice(0, index).some(([a, b]) => a === x && b === y),
    );
    const tip = corners.find(([x]) => corners.filter(([other]) => other === x).length === 1);
    const base = corners.find((corner) => corner !== tip);
    if (corners.length !== 3 || tip === undefined || base === undefined) return [];
    return [{ x: tip[0], y: tip[1], right: tip[0] > base[0], fill: fill.toLowerCase() }];
  });
  const taken = new Set<object>();
  let lost = 0;
  let unheaded = 0;
  let recolored = 0;
  for (const { x0, x1, middle, color } of rows) {
    const near = <T extends { x: number; y: number; fill: string }>(
      own: readonly T[],
      x: number,
    ): T | undefined => {
      const close = own.filter(
        (one) =>
          !taken.has(one) && Math.abs(one.x - x) <= ROUNDING && Math.abs(one.y - middle) <= 1,
      );
      return close.find((one) => one.fill.toLowerCase() === color) ?? close[0];
    };
    const dot = near(dots, x0);
    if (dot === undefined) lost++;
    else taken.add(dot);
    const head = near(
      heads.filter((one) => one.right === x1 > x0),
      x1,
    );
    if (head !== undefined) taken.add(head);
    else if (Math.abs(x1 - x0) > ROUNDING) unheaded++;
    const drawn = [dot, head].filter((one) => one !== undefined);
    if (color !== undefined && drawn.some((one) => one.fill.toLowerCase() !== color)) recolored++;
  }
  if (lost > 0) faults.push(`${lost} rows have no dot where they start`);
  if (unheaded > 0) faults.push(`${unheaded} rows have no arrowhead where they end`);
  const strays = [...dots, ...heads].filter((one) => !taken.has(one)).length;
  if (strays > 0) faults.push(`${strays} ends of arrows are drawn that stand for no row`);
  if (recolored > 0) {
    faults.push(`${recolored} rows' arrows are drawn in another color than their series'`);
  }
  return faults;
}

/** Whether a point stands in a plot, or a pixel past its edge. */
const within = ({ x, y }: { x: number; y: number }, plot: Rect): boolean =>
  beyond({ x0: x, y0: y, x1: x, y1: y }, plot) < 1;

// Points.

function pointFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
  cutOff: boolean,
  others: number,
): string[] {
  const logX = logAxis(options, "x");
  const logY = logAxis(options, "y");
  const mapX = axisMap(read, "x", logX);
  const mapY = axisMap(read, "left", logY);
  // Every point as Herceg draws it: a circle or another of its symbols.
  // A shape the reader cannot read as one fails, never counts as no point.
  const faults: string[] = [];
  for (const { spec } of marks) {
    const symbol = spec.symbol;
    if (
      typeof symbol === "string" &&
      !(SYMBOLS as readonly string[]).includes(symbol) &&
      columnNamed(result.columns, symbol) === undefined
    ) {
      faults.push(`its points are drawn as “${symbol}”, which the suite cannot read`);
    }
  }
  const unread = read.glyphs.filter((glyph) => glyph.symbol === undefined);
  if (unread.length > 0 && others === 0) {
    faults.push(`${unread.length} points are drawn in a shape the suite cannot read`);
  }
  const centers = read.glyphs.filter((glyph) => glyph.symbol !== undefined);
  const inside = centers.filter(
    (center) =>
      beyond({ x0: center.x, y0: center.y, x1: center.x, y1: center.y }, center.plot) === 0,
  );
  if (inside.length < centers.length && !cutOff) {
    faults.push(
      `${centers.length - inside.length} points pass the plot's edge, and no issue says so`,
    );
  }
  const plot = read.plots[0];
  const expected: [number, number, string | undefined][] = [];
  for (const mark of marks) {
    const { spec } = mark;
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    const size = fieldOf(spec, "size");
    if (x === undefined || y === undefined) continue;
    const placed = placedRows(mark, result, [
      { field: x, log: logX },
      { field: y, log: logY },
    ]);
    const xs = numbersOf(result, x);
    const ys = numbersOf(result, y);
    const sizes = size === undefined ? undefined : numbersOf(result, size);
    for (let row = 0; row < result.rowCount; row++) {
      if (!placed[row]) continue;
      const sized = sizes?.[row];
      if (sizes !== undefined && !(Number.isFinite(sized ?? Number.NaN) && (sized ?? 0) >= 0)) {
        continue;
      }
      expected.push([xs[row] ?? 0, ys[row] ?? 0, colorOf(mark, options, result, row, y)]);
    }
  }
  if (mapX === undefined || mapY === undefined || plot === undefined) {
    if (inside.length !== expected.length) {
      faults.push(`${inside.length} points are drawn for ${expected.length} rows`);
    }
    return faults;
  }
  // Rows past an end set for an axis are cut off: only those inside are
  // drawn, inside as a point's center is, within Herceg's rounding.
  const [low, high] = [mapY(plot.y1 + ROUNDING), mapY(plot.y0 - ROUNDING)].sort(
    (a, b) => a - b,
  ) as [number, number];
  const shown = expected.filter(([, value]) => value >= low && value <= high);
  if (inside.length !== shown.length) {
    faults.push(`${inside.length} points are drawn for ${shown.length} rows`);
    return faults;
  }
  const unitX = Math.abs(mapX(1) - mapX(0));
  const unitY = Math.abs(mapY(1) - mapY(0));
  // Each row's point, within a pixel and a half on each axis, in its
  // series' color; the counts above are equal.
  let lost = 0;
  let recolored = 0;
  const near = (value: number, drawn: number, unit: number) =>
    Math.abs(drawn - value) <= unit * 1.5 + Math.abs(value) * 0.005;
  for (const [vx, vy, color] of shown) {
    const at = inside.filter(
      (center) => near(vx, mapX(center.x), unitX) && near(vy, mapY(center.y), unitY),
    );
    if (at.length === 0) lost++;
    else if (color !== undefined && !at.some((center) => center.fill.toLowerCase() === color)) {
      recolored++;
    }
  }
  if (lost > 0) faults.push(`${lost} rows have no point at their two numbers`);
  if (recolored > 0) {
    faults.push(`${recolored} rows' points are drawn in another color than their series'`);
  }
  return faults;
}

// Parts of a whole.

/** A mark's amounts by its groups, from the result: finite, zero or more, summed per group. */
function amountsBy(
  result: ResultSet,
  groups: readonly string[],
  value: string,
): Map<string, number> {
  const amounts = numbersOf(result, value);
  const out = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const amount = amounts[row] ?? Number.NaN;
    if (!Number.isFinite(amount) || amount < 0) continue;
    const key = JSON.stringify(groups.map((group) => keyAt(result, group, row)));
    out.set(key, (out.get(key) ?? 0) + amount);
  }
  return out;
}

function pieFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
): string[] {
  const colored = slicesByColor(read, marks, options, result);
  if (colored !== undefined) return colored;
  const amounts: number[] = [];
  for (const { spec } of marks) {
    const category = fieldOf(spec, "category");
    const value = fieldOf(spec, "value");
    if (category === undefined || value === undefined) return [];
    amounts.push(
      ...[...amountsBy(result, [category], value).values()].filter((amount) => amount > 0),
    );
  }
  const whole = amounts.reduce((sum, amount) => sum + amount, 0);
  // Slices are 2 px apart: a slice too thin for that is not drawn.
  const sectors = read.sectors.filter((sector) => sector.to - sector.from > 0.01);
  if (whole === 0) return sectors.length === 0 ? [] : ["a pie of nothing draws slices"];
  const shares = amounts.map((amount) => amount / whole).sort((a, b) => b - a);
  const drawn = sectors.map((sector) => (sector.to - sector.from) / 360).sort((a, b) => b - a);
  const visible = shares.filter((share) => share > 0.01);
  if (drawn.length < Math.min(visible.length, 1) || drawn.length > shares.length) {
    return [`${drawn.length} slices are drawn for ${shares.length} parts`];
  }
  // The smaller slices past the ones drawn are gathered into one.
  const expected =
    drawn.length >= shares.length
      ? shares
      : [
          ...shares.slice(0, drawn.length - 1),
          shares.slice(drawn.length - 1).reduce((sum, share) => sum + share, 0),
        ];
  const gap = 4 / (2 * Math.PI * 60);
  const { expected: missing } = unmatched(drawn, expected, () => gap + 0.005);
  const lost = missing.filter((share) => share > gap + 0.005);
  return lost.length > 0
    ? [
        `slices of ${lost
          .slice(0, 3)
          .map((share) => `${(share * 100).toFixed(1)}%`)
          .join(", ")} are not drawn as their share`,
      ]
    : [];
}

/**
 * A pie's slices by their colors: each slice's share against the share of
 * the parts drawn in its color (the slices gathered as "Other" in that
 * slice's color). Undefined where the colors do not tell the slices apart.
 */
function slicesByColor(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
): string[] | undefined {
  const { map } = colorScaleOf(options);
  const colorAt = (key: string) => map.get(key);
  const sectors = read.sectors.filter((sector) => sector.to - sector.from > 0.01);
  const fills = sectors.map((sector) => sector.fill.toLowerCase());
  if (new Set(fills).size !== fills.length) return undefined;
  const parts = new Map<string, number>();
  for (const { spec } of marks) {
    const category = fieldOf(spec, "category");
    const value = fieldOf(spec, "value");
    if (category === undefined || value === undefined) return undefined;
    const amounts = numbersOf(result, value);
    for (let row = 0; row < result.rowCount; row++) {
      const amount = amounts[row] ?? Number.NaN;
      if (!Number.isFinite(amount) || amount <= 0) continue;
      const key = keyOf(keyAt(result, category, row));
      // A part with no color of its own is gathered as "Other".
      const color = colorAt(key) ?? colorAt(OTHER);
      if (color === undefined) return undefined;
      parts.set(color, (parts.get(color) ?? 0) + amount);
    }
  }
  const whole = [...parts.values()].reduce((sum, amount) => sum + amount, 0);
  if (whole === 0) return sectors.length === 0 ? [] : ["a pie of nothing draws slices"];
  const gap = 4 / (2 * Math.PI * 60);
  let wrong = 0;
  for (const [color, amount] of parts) {
    const share = amount / whole;
    const own = sectors.filter((sector) => sector.fill.toLowerCase() === color);
    const drawn = own.reduce((sum, sector) => sum + (sector.to - sector.from) / 360, 0);
    if (share > gap + 0.005 && Math.abs(drawn - share) > gap + 0.005) wrong++;
  }
  const strays = fills.filter((fill) => !parts.has(fill)).length;
  return [
    ...(wrong > 0 ? [`${wrong} slices are not drawn as their share in their color`] : []),
    ...(strays > 0 ? [`${strays} slices are drawn in a color no part has`] : []),
  ];
}

function funnelFaults(read: DrawingRead, marks: readonly DataMark[], result: ResultSet): string[] {
  const amounts: number[] = [];
  for (const { spec } of marks) {
    const category = fieldOf(spec, "category");
    const value = fieldOf(spec, "value");
    if (category === undefined || value === undefined) return [];
    amounts.push(
      ...[...amountsBy(result, [category], value).values()].filter((amount) => amount > 0),
    );
  }
  // A stage too small for any screen is seen as none.
  const most = Math.max(0, ...amounts);
  amounts.splice(0, amounts.length, ...amounts.filter((amount) => !unseen(amount, most)));
  // A stage is a box; the bands between stages are drawn faint, as
  // polygons, or as boxes between stages as wide as each other.
  const stages = read.boxes.filter((box) => box.x1 - box.x0 > 0.5 && box.opacity >= 0.5);
  const widest = Math.max(0, ...stages.map((box) => box.x1 - box.x0));
  const largest = Math.max(...amounts);
  // A stage under a pixel wide against the widest (30 of 100,000) is drawn
  // true to its size, and may be read or not; every other is read.
  const seen = amounts.filter((amount) => (amount / largest) * widest >= 1);
  if (stages.length < seen.length || stages.length > amounts.length) {
    return [`${stages.length} stages are drawn for ${amounts.length} amounts`];
  }
  const { expected: unread } = unmatched(
    stages.map((box) => (box.x1 - box.x0) / widest),
    amounts.map((amount) => amount / largest),
    () => 2 / widest + 0.005,
  );
  const missing = unread.filter((share) => share * widest >= 1);
  return missing.length > 0
    ? [`${missing.length} stages are not as wide as their amounts against the largest`]
    : [];
}

function treemapFaults(read: DrawingRead, marks: readonly DataMark[], result: ResultSet): string[] {
  // A group's rectangle holds its own: the leaves are those holding none.
  const holds = (outer: Rect, inner: Rect) =>
    outer !== inner &&
    inner.x0 >= outer.x0 - 0.05 &&
    inner.x1 <= outer.x1 + 0.05 &&
    inner.y0 >= outer.y0 - 0.05 &&
    inner.y1 <= outer.y1 + 0.05;
  const amounts: number[] = [];
  for (const { spec } of marks) {
    const value = fieldOf(spec, "value");
    const path = fieldsOf(spec, "path");
    if (value === undefined) return [];
    amounts.push(...[...amountsBy(result, path, value).values()].filter((amount) => amount > 0));
  }
  // A group of one leaf is drawn as a box the leaf's own box covers: the two are one.
  const same = (a: Rect, b: Rect) =>
    Math.abs(a.x0 - b.x0) <= 0.05 &&
    Math.abs(a.x1 - b.x1) <= 0.05 &&
    Math.abs(a.y0 - b.y0) <= 0.05 &&
    Math.abs(a.y1 - b.y1) <= 0.05;
  const all = read.boxes
    .filter((box) => box.x1 - box.x0 > 0.05 && box.y1 - box.y0 > 0.05)
    .filter((box, index, list) => !list.slice(index + 1).some((other) => same(box, other)));
  const boxes = all.filter((box) => !all.some((other) => holds(box, other)));
  const areas = boxes.map((box) => (box.x1 - box.x0) * (box.y1 - box.y0));
  const whole = amounts.reduce((sum, amount) => sum + amount, 0);
  const drawnWhole = areas.reduce((sum, area) => sum + area, 0);
  if (whole === 0) return boxes.length === 0 ? [] : ["a treemap of nothing draws rectangles"];
  // Rectangles too small to draw are left out by Herceg; the rest are their shares, less the gaps between them.
  const shares = amounts.map((amount) => amount / whole);
  const drawn = areas.map((area) => area / drawnWhole);
  if (boxes.length > amounts.length)
    return [`${boxes.length} rectangles are drawn for ${amounts.length} amounts`];
  const { expected: missing } = unmatched(drawn, shares, (share) => 0.02 + share * 0.15);
  const lost = missing.filter((share) => share > 0.01);
  return lost.length > 0
    ? [
        `${lost.length} rectangles are not drawn as their amount's share (${lost
          .slice(0, 3)
          .map((share) => `${(share * 100).toFixed(1)}%`)
          .join(", ")})`,
      ]
    : [];
}

function sunburstFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
): string[] {
  const faults: string[] = [];
  for (const { spec } of marks) {
    const value = fieldOf(spec, "value");
    const path = fieldsOf(spec, "path");
    if (value === undefined || path.length === 0) continue;
    // Each ring, inside out, holds the groups of the levels down to it; a
    // row ends at its first missing level.
    const rings = [...new Set(read.sectors.map((sector) => Math.round(sector.r)))].sort(
      (a, b) => a - b,
    );
    const amounts = numbersOf(result, value);
    let whole = 0;
    for (let row = 0; row < result.rowCount; row++) {
      const amount = amounts[row] ?? Number.NaN;
      if (Number.isFinite(amount) && amount >= 0) whole += amount;
    }
    if (whole === 0) continue;
    rings.forEach((radius, level) => {
      const groups = new Map<string, number>();
      for (let row = 0; row < result.rowCount; row++) {
        const amount = amounts[row] ?? Number.NaN;
        if (!Number.isFinite(amount) || amount < 0) continue;
        const keys = path.slice(0, level + 1).map((field) => keyAt(result, field, row));
        const end = keys.indexOf(null);
        if (end >= 0 && end < level) continue;
        const key = JSON.stringify(keys);
        groups.set(key, (groups.get(key) ?? 0) + amount);
      }
      const expected = [...groups.values()]
        .map((amount) => amount / whole)
        .filter((share) => share > 0);
      const drawn = read.sectors
        .filter((sector) => Math.round(sector.r) === radius)
        .map((sector) => (sector.to - sector.from) / 360);
      const { expected: missing } = unmatched(drawn, expected, () => 0.012);
      const lost = missing.filter((share) => share > 0.012);
      if (lost.length > 0) {
        faults.push(`ring ${level + 1} draws no slice of its share for ${lost.length} groups`);
      }
    });
  }
  return faults;
}

function gaugeFaults(read: DrawingRead, marks: readonly DataMark[], result: ResultSet): string[] {
  const faults: string[] = [];
  for (const { spec } of marks) {
    const value = fieldOf(spec, "value");
    if (value === undefined) continue;
    const min = typeof spec.min === "number" ? spec.min : 0;
    const max = typeof spec.max === "number" ? spec.max : 100;
    const own = numbersOf(result, value)[0] ?? Number.NaN;
    // The dial's value and its track share one radius, inside the bands.
    const radii = [...new Set(read.sectors.map((sector) => Math.round(sector.r)))].sort(
      (a, b) => a - b,
    );
    const dial = read.sectors.filter((sector) => Math.round(sector.r) === radii[0]);
    const span = dial.reduce((sum, sector) => sum + (sector.to - sector.from), 0);
    // The value's arc starts where the dial does: the slice no other ends
    // at. A half circle's center is found only roughly from its ends, a
    // tenth of a pixel apart from where they would be: ends meet within 3°.
    const meets = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180) < 3;
    const first = dial.find((sector) => !dial.some((other) => meets(other.to, sector.from)));
    const shown = Number.isFinite(own) ? Math.min(1, Math.max(0, (own - min) / (max - min))) : 0;
    // A value past an end is drawn at that end. A dial of one slice is the
    // value's arc, full, or the track, empty.
    const drawn =
      dial.length < 2
        ? Math.round(shown)
        : first === undefined
          ? 0
          : (first.to - first.from) / span;
    if (Math.abs(drawn - shown) > 0.01) {
      faults.push(
        `the dial is drawn ${(drawn * 100).toFixed(0)}% full for a value ${(shown * 100).toFixed(0)}% along it`,
      );
    }
  }
  return faults;
}

// Tiles, tables, and pivots.

function tileFaults(
  drawing: Extract<Drawing, { kind: "tile" }>,
  result: ResultSet,
  stored: StoredSettings,
): string[] {
  const { tile, source } = drawing;
  const faults: string[] = [];
  if (source === null) return tile.value === null ? [] : ["a tile shows a value of no row"];
  const values = numbersOf(result, source.column);
  const column = columnNamed(result.columns, source.column);
  const format = column && declared(column, stored).format;
  if (tile.type === "trend") {
    // The last period's value against the one before: read from the result by its times.
    const time = result.columns.find(
      (column) => column.encoding === "epoch-ms" && column.role === "dimension",
    );
    if (time === undefined) return faults;
    const times = numbersOf(result, time.name);
    const rows: number[] = [];
    for (let row = 0; row < result.rowCount; row++) {
      if (
        Number.isFinite(times[row] ?? Number.NaN) &&
        !(Math.abs(values[row] ?? 0) === Number.POSITIVE_INFINITY)
      ) {
        rows.push(row);
      }
    }
    rows.sort((a, b) => (times[a] ?? 0) - (times[b] ?? 0));
    const last = rows.at(-1);
    const before = rows.at(-2);
    const at = (row: number | undefined) => {
      const value = row === undefined ? Number.NaN : (values[row] ?? Number.NaN);
      return Number.isNaN(value) ? null : value;
    };
    if (tile.value !== at(last)) faults.push(`the trend shows ${tile.value} for ${at(last)}`);
    faults.push(...tileTextFaults(tile.text, at(last), "the trend", format));
    if (before !== undefined && tile.previous !== at(before)) {
      faults.push(`the trend compares with ${tile.previous} for ${at(before)}`);
    }
    if (before !== undefined && tile.previousText !== null) {
      faults.push(
        ...tileTextFaults(tile.previousText, at(before), "the trend's period before", format),
      );
      // Two values compared are never written alike where they differ.
      const now = at(last);
      const then = at(before);
      if (now !== null && then !== null && now !== then && tile.text === tile.previousText) {
        faults.push(`the trend writes ${now} and ${then} alike, “${tile.text}”, beside a change`);
      }
    }
    // The change between them, as a share of the period before.
    const now = at(last);
    const then = at(before);
    if (now !== null && then !== null && then !== 0 && tile.changeText !== null) {
      const a = last === undefined ? undefined : rowDigits(result, source.column, last);
      const b = before === undefined ? undefined : rowDigits(result, source.column, before);
      const expected = a && b ? changeOf(a, b) : (now - then) / Math.abs(then);
      if (expected !== undefined)
        faults.push(...tileTextFaults(tile.changeText, expected, "the trend's change"));
    }
    if (tile.sparkline !== null) {
      const sparkline = tile.sparkline;
      const read = readDrawing(renderToSVG({ ...sparkline, width: 200, height: 60 }));
      // A line without axes: its points against the periods' values, in their order.
      const points = runPoints(read, undefined).flatMap((run) => run.points);
      const order = rows.map((row) => at(row)).filter((value): value is number => value !== null);
      if (points.length !== order.length) {
        faults.push(`the trend's line has ${points.length} points for ${order.length} periods`);
      } else if (order.length >= 2) {
        const sorted = [...points].sort((a, b) => a[0] - b[0]);
        const low = Math.min(...order);
        const high = Math.max(...order);
        const top = Math.min(...sorted.map(([, y]) => y));
        const bottom = Math.max(...sorted.map(([, y]) => y));
        const wrong = sorted.some(([, y], index) => {
          const expected = high === low ? 0.5 : ((order[index] ?? 0) - low) / (high - low);
          const drawn = bottom === top ? 0.5 : (bottom - y) / (bottom - top);
          return Math.abs(expected - drawn) > 0.05;
        });
        if (wrong) faults.push("the trend's line follows another order than its periods");
        if (sorted.some((point, index) => point !== points[index])) {
          faults.push("the trend's line runs back along its axis");
        }
      }
    }
    return faults;
  }
  const first = values[0] ?? Number.NaN;
  const expected = Number.isNaN(first) ? null : first;
  if (tile.value !== expected) faults.push(`the tile shows ${tile.value} for ${expected}`);
  faults.push(...tileTextFaults(tile.text, expected, "the tile", format));
  if (tile.type === "progress") {
    faults.push(...tileTextFaults(tile.goalText, tile.goal, "the tile's goal", format));
    // How far along: never reached, written as reached, nor none, as none
    // (a hair past the goal has reached it, and reads 100%).
    if (expected !== null && tile.goal !== 0 && Number.isFinite(expected / tile.goal)) {
      const original = rowDigits(result, source.column, 0);
      const share = original ? shareOfGoal(original, tile.goal) : expected / tile.goal;
      faults.push(...tileTextFaults(tile.shareText, share, "the tile's share of its goal"));
      const read = writtenNumber(tile.shareText);
      if (share < 1 && read !== undefined && read.value === 1) {
        faults.push(`the tile writes ${tile.shareText} for a share of ${share}`);
      }
    }
  }
  return faults;
}

function gridFaults(
  drawing: Extract<Drawing, { kind: "grid" }>,
  result: ResultSet,
  stored: StoredSettings,
): string[] {
  const model = createGridModel(gridModelOptions(drawing, toHercegTable(sourceResult(result))));
  // A grouped table, every group open, shows each row once under its groups' rows.
  if (model.groups !== null) model.expandAll();
  const records = [...Array(model.rowCount).keys()].filter((row) => model.row(row).kind === "row");
  if (records.length !== result.rowCount) {
    return [`the table shows ${records.length} rows of ${result.rowCount}`];
  }
  const faults: string[] = groupFaults(model, result);
  // Numbers and times, each written as the column's display writes the result's value.
  model.columnLayout.forEach((column, index) => {
    const field = column.field;
    if (typeof field !== "string") return;
    const found = columnNamed(result.columns, field);
    if (found === undefined || found.encoding !== "f64") return;
    const display = declared(found, stored);
    const where = { locale: drawing.locale ?? "en-US", timeZone: drawing.timeZone ?? "UTC" };
    const values = numbersOf(result, field);
    if (drawing.totals?.[field] && model.totalsRow) {
      const digits = rowSum(
        result,
        field,
        records.map((row) => model.rowAt(row)),
      );
      if (digits !== undefined) {
        const expected = writeDigits(digits, display.format, where.locale);
        const shown = model.totalsRow.textAt(index);
        if (expected !== shown)
          faults.push(`the table totals ${field} to ${shown} instead of ${expected}`);
      }
    }
    for (const row of records) {
      const value = values[model.rowAt(row)] ?? Number.NaN;
      // A missing value is written as the grid writes them all.
      if (!Number.isFinite(value)) continue;
      // A number carried as digits is written as its digits.
      const digits = digitsOf(result, field, value);
      const written =
        digits !== undefined
          ? writeDigits(digits, display.format, where.locale)
          : writeCell(found, display, value, where);
      const shown = model.cellAt(row, index).text;
      if (shown !== written) {
        faults.push(`the table writes ${shown} for ${written} in ${field}`);
        return;
      }
    }
  });
  return faults;
}

/**
 * Faults of a grouped table's group rows, every group open: each says how
 * many rows it holds, and that many rows stand below it before the next
 * group of its level or above.
 */
function groupFaults(model: ReturnType<typeof createGridModel>, result: ResultSet): string[] {
  if (model.groups === null) return [];
  const faults: string[] = [];
  let top = 0;
  for (let row = 0; row < model.rowCount; row++) {
    const header = model.row(row);
    if (header.kind !== "group") continue;
    if (header.level === 1) top += header.rows;
    let below = 0;
    for (let next = row + 1; next < model.rowCount; next++) {
      const shown = model.row(next);
      if (shown.kind === "group" && shown.level <= header.level) break;
      if (shown.kind === "row") below++;
    }
    if (below !== header.rows) {
      faults.push(`the group ${JSON.stringify(header.key)} says ${header.rows} rows over ${below}`);
      break;
    }
  }
  if (top !== result.rowCount) faults.push(`the groups hold ${top} rows of ${result.rowCount}`);
  return faults;
}

function pivotFaults(
  drawing: Extract<Drawing, { kind: "pivot" }>,
  result: ResultSet,
  stored: StoredSettings,
): string[] {
  const options = pivotModelOptions(drawing, toHercegTable(sourceResult(result)));
  const model = createPivotGridModel(options);
  const faults: string[] = [];
  // Each cell's rows in the result, by the two groupings.
  const cells = new Map<string, number[]>();
  for (let row = 0; row < result.rowCount; row++) {
    const key = JSON.stringify([
      keyAt(result, drawing.rows, row),
      keyAt(result, drawing.pivot, row),
    ]);
    cells.set(key, [...(cells.get(key) ?? []), row]);
  }
  const apart = new Map((drawing.apart ?? []).map((entry) => [entry.column, entry.several]));
  for (const { column: measure } of drawing.measures) {
    const found = columnNamed(result.columns, measure);
    if (found === undefined) continue;
    const adds = addsUp(found);
    const values = numbersOf(result, measure);
    // A pivot writes a missing value as the field's missing text, or nothing.
    const declaredOwn = declared(found, stored);
    const where = { locale: drawing.locale ?? "en-US", timeZone: drawing.timeZone ?? "UTC" };
    const display = {
      text: (value: string | number | null) => writeCell(found, declaredOwn, value, where),
      format: (value: number) => writeCell(found, declaredOwn, value, where),
    };
    const data = result.data[result.columns.indexOf(found)];
    // A value a cell holds, as its field keys it (a boolean as its label); none for missing.
    const heldAt = (row: number): string | number | undefined => {
      const value = data === undefined ? null : valueAt(data, row);
      if (value === null) return undefined;
      if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
      return String(value);
    };
    // What each cell should say, from its rows.
    const expected: string[] = [];
    for (const own of cells.values()) {
      const finite = own.map((row) => values[row] ?? Number.NaN).filter(Number.isFinite);
      if (!adds) {
        // The one value its rows hold (as its cells write it), none, or several different ones.
        const held = [...new Set(own.map(heldAt).filter((value) => value !== undefined))];
        expected.push(held.length > 1 ? (apart.get(measure) ?? "") : display.text(held[0] ?? null));
      } else {
        // A sum of no values is no value, not zero.
        const digits = rowSum(result, measure, own);
        expected.push(
          digits !== undefined
            ? writeDigits(digits, declaredOwn.format, where.locale)
            : display.format(
                finite.length === 0 ? Number.NaN : finite.reduce((sum, value) => sum + value, 0),
              ),
        );
      }
    }
    // What the pivot shows in the measure's cells, across every column of it.
    const shown: string[] = [];
    model.columnLayout.forEach((column, index) => {
      const own = options.data.read().column(column.id);
      if (own === undefined || own.kind !== "value" || own.aggregate.name !== measure) return;
      for (let row = 0; row < model.rowCount; row++) {
        const state = model.cellAt(row, index);
        const pivoted = options.data
          .read()
          .value(row, options.data.read().indexOf(own.value), measure);
        if (pivoted === undefined) continue;
        shown.push(state.text);
      }
    });
    const sorted = (list: string[]) => [...list].sort().join(" | ");
    if (sorted(shown) !== sorted(expected)) {
      faults.push(`the pivot's cells of ${measure} say ${sorted(shown)} for ${sorted(expected)}`);
    }
  }
  return faults;
}
