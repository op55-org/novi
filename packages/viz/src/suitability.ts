import {
  family,
  isAdditive,
  isBinned,
  isDimension,
  isLatitude,
  isLongitude,
  isMeasure,
  isNumber,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
import type { Suitability } from "./contracts.ts";
import { type ResultStats, statsOf } from "./stats.ts";

/**
 * How well each visualization fits a result, from its columns' roles and
 * kinds and the result's row and distinct counts. Light and synchronous:
 * the picker calls it for every visualization as a result arrives.
 */

const fit = (score: number): Suitability => ({
  fits: true,
  score: Math.max(0.01, Math.min(1, score)),
});
const misfit = (reason: string): Suitability => ({ fits: false, reason });

/** The columns of a result, sorted by what charts do with them. */
export interface Shape {
  dimensions: VizColumn[];
  /** Groupings of names: text or booleans. */
  names: VizColumn[];
  times: VizColumn[];
  measures: VizColumn[];
  /** Numbers that are not identifiers, groupings or not. */
  numbers: VizColumn[];
  /** Whether the result is a summary (it has aggregations or groupings). */
  summary: boolean;
  rows: number;
}

export function shapeOf(columns: readonly VizColumn[], stats: ResultStats): Shape {
  const dimensions = columns.filter(isDimension);
  return {
    dimensions,
    names: dimensions.filter(
      (column) => family(column) === "string" || family(column) === "boolean",
    ),
    times: dimensions.filter(isTemporal),
    measures: columns.filter(isMeasure),
    numbers: columns.filter(
      (column) =>
        isNumber(column) && column.semanticType !== "key" && column.semanticType !== "foreign-key",
    ),
    summary: columns.some((column) => column.kind === "aggregation" || column.kind === "breakout"),
    rows: stats.rowCount,
  };
}

/**
 * Two groupings of names where one lies inside the other, as a product lies
 * in its category: each value of `inner` is in one row only, and `outer`
 * has fewer values. Such a result is a list of the inner values, each with
 * the outer one it belongs to, not a crosstab: charts draw the inner values
 * and color them by the outer.
 */
export function nestedNames(
  columns: readonly VizColumn[],
  stats: ResultStats,
): { inner: VizColumn; outer: VizColumn } | undefined {
  const shape = shapeOf(columns, stats);
  const [a, b] = shape.names;
  if (shape.dimensions.length !== 2 || shape.names.length !== 2 || !a || !b) return undefined;
  for (const [inner, outer] of [
    [a, b],
    [b, a],
  ] as const) {
    const own = statsOf(stats, inner.name);
    if (
      !own.distinctCapped &&
      own.distinct === stats.rowCount &&
      statsOf(stats, outer.name).distinct < own.distinct
    ) {
      return { inner, outer };
    }
  }
  return undefined;
}

const NEEDS_NUMBER = "Needs a number to measure.";
const NEEDS_GROUPING = "Needs a grouping, such as a date or a category, and a number to measure.";

function distinct(stats: ResultStats, column: VizColumn | undefined): number {
  return column ? statsOf(stats, column.name).distinct : 0;
}

function nonNegative(stats: ResultStats, column: VizColumn | undefined): boolean {
  if (!column) return false;
  const { min } = statsOf(stats, column.name);
  return min === null || (typeof min === "number" && min >= 0);
}

export function tableFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (!shape.summary) return fit(0.9);
  if (shape.dimensions.length >= 3 || columns.length > 6) return fit(0.6);
  return fit(0.3);
}

export function numberFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.numbers.length === 0) return misfit("Needs a number to show.");
  if (shape.rows === 1 && shape.dimensions.length === 0)
    return fit(shape.measures.length === 1 ? 1 : 0.8);
  if (shape.rows === 1) return fit(0.5);
  return fit(0.1);
}

export function trendFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.times.length === 0 || shape.numbers.length === 0) {
    return misfit("Needs a number grouped by a time unit, such as revenue by month.");
  }
  if (shape.dimensions.length > shape.times.length) {
    return misfit("Needs one row per period: group by time alone.");
  }
  if (shape.rows < 2) return misfit("Needs at least two periods to compare.");
  return fit(0.65);
}

export function progressFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.numbers.length === 0) return misfit("Needs a number to show against a goal.");
  return fit(shape.rows === 1 ? 0.45 : 0.1);
}

export function gaugeFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.numbers.length === 0) return misfit("Needs a number to show on a dial.");
  return fit(shape.rows === 1 ? 0.4 : 0.1);
}

/** Line and area: best over time. */
export function lineFit(
  columns: readonly VizColumn[],
  stats: ResultStats,
  area = false,
): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0 && shape.numbers.length === 0) return misfit(NEEDS_NUMBER);
  const x = shape.times[0] ?? shape.dimensions[0];
  if (!x) {
    if (!shape.summary && columns.some(isTemporal)) return fit(0.25);
    return misfit(NEEDS_GROUPING);
  }
  if (shape.rows < 2) return misfit("Needs at least two rows to draw a line.");
  const others = shape.dimensions.filter((column) => column !== x);
  const split = others[0];
  if (others.length > 1) return fit(0.15);
  if (split && distinct(stats, split) > 20) return fit(0.2);
  const penalty = area ? 0.15 : 0;
  if (isTemporal(x)) return fit(0.95 - penalty);
  if (isNumber(x)) return fit(0.5 - penalty);
  return fit(0.35 - penalty);
}

/** Vertical bars: best for a few categories. */
export function barFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const x = shape.dimensions[0];
  if (!x) return misfit(NEEDS_GROUPING);
  if (shape.dimensions.length > 2) return fit(0.15);
  const values = distinct(stats, x);
  if (isTemporal(x)) return fit(0.7);
  if (isBinned(x)) return fit(0.6);
  if (values <= 12) return fit(0.9);
  if (values <= 40) return fit(0.55);
  return fit(0.2);
}

/** Horizontal bars: best for many categories with long names. */
export function rowFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const y = shape.names[0];
  if (!y) return misfit("Needs a grouping of names, such as a category, and a number to measure.");
  if (shape.dimensions.length > 2) return fit(0.15);
  const values = distinct(stats, y);
  if (values > 12 && values <= 60) return fit(0.85);
  if (values <= 12) return fit(0.6);
  return fit(0.3);
}

export function comboFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length < 2)
    return misfit("Needs two numbers to measure, such as revenue and orders.");
  const x = shape.times[0] ?? shape.dimensions[0];
  if (!x) return misfit(NEEDS_GROUPING);
  if (shape.dimensions.length > 1)
    return misfit("Needs one grouping: each number is drawn once per value.");
  return fit(isTemporal(x) ? 0.7 : 0.5);
}

export function pieFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const measure = shape.measures[0];
  if (!measure) return misfit(NEEDS_NUMBER);
  const slices = shape.names[0];
  if (!slices) return misfit("Needs a grouping of names, such as a category, to slice by.");
  if (shape.dimensions.length > 1) return misfit("Needs one grouping: a slice per value.");
  if (!nonNegative(stats, measure)) return misfit("Needs numbers that are zero or more.");
  const values = distinct(stats, slices);
  if (values <= 1) return misfit("Needs at least two values to compare.");
  if (values <= 6) return fit(0.6);
  if (values <= 12) return fit(0.4);
  return fit(0.15);
}

export function funnelFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const measure = shape.measures[0];
  if (!measure) return misfit(NEEDS_NUMBER);
  if (!shape.names[0])
    return misfit("Needs a grouping of steps, such as the stages of a checkout.");
  if (shape.dimensions.length > 1) return misfit("Needs one grouping: a step per value.");
  if (!nonNegative(stats, measure)) return misfit("Needs numbers that are zero or more.");
  return fit(shape.rows <= 8 ? 0.35 : 0.1);
}

export function treemapFit(
  columns: readonly VizColumn[],
  stats: ResultStats,
  levels = 2,
): Suitability {
  const shape = shapeOf(columns, stats);
  const measure = shape.measures[0];
  if (!measure) return misfit(NEEDS_NUMBER);
  if (shape.names.length === 0) return misfit("Needs a grouping of names, such as a category.");
  if (!nonNegative(stats, measure)) return misfit("Needs numbers that are zero or more.");
  if (shape.dimensions.length > levels) return fit(0.1);
  return fit(shape.names.length >= 2 ? 0.5 : 0.3);
}

export function sunburstFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const base = treemapFit(columns, stats, 3);
  if (!base.fits) return base;
  if (shape.names.length < 2)
    return misfit("Needs two or three groupings of names, one inside another.");
  return fit(0.4);
}

export function scatterFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.numbers.length < 2) return misfit("Needs two numbers: one across, one up.");
  if (shape.rows < 3) return misfit("Needs at least three rows to show how two numbers relate.");
  return fit(shape.summary ? (shape.measures.length >= 2 ? 0.45 : 0.25) : 0.6);
}

export function histogramFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const binned = columns.find(isBinned);
  if (binned) return fit(shape.dimensions.length === 1 ? 0.85 : 0.3);
  if (!shape.summary && shape.numbers.length > 0 && shape.rows >= 10) return fit(0.4);
  return misfit("Needs numbers grouped into bins, or rows with a number to bin.");
}

export function heatmapFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  if (shape.dimensions.length !== 2)
    return misfit("Needs exactly two groupings: one across, one down.");
  return fit(0.5);
}

export function pivotFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  if (shape.dimensions.length !== 2)
    return misfit("Needs exactly two groupings: one down, one across.");
  return fit(shape.measures.every(isAdditive) ? 0.6 : 0.45);
}

export function boxPlotFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.summary && columns.some((column) => column.kind === "aggregation")) {
    return misfit("Needs rows, not a summary: each box shows how one group's values spread.");
  }
  const groups = columns.filter(
    (column) =>
      (family(column) === "string" || family(column) === "boolean") &&
      column.semanticType !== "key",
  );
  if (shape.numbers.length === 0 || groups.length === 0) {
    return misfit("Needs rows with a number and a grouping of names.");
  }
  return fit(shape.rows >= 20 ? 0.35 : 0.1);
}

export function sankeyFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  if (shape.names.length < 2)
    return misfit("Needs two groupings of names: where flows start, and where they go.");
  return fit(shape.dimensions.length === 2 ? 0.3 : 0.1);
}

export function radarFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const spokes = shape.names.find((column) => {
    const values = distinct(stats, column);
    return values >= 3 && values <= 24;
  });
  if (!spokes) return misfit("Needs a grouping with 3 to 24 values for the spokes.");
  if (shape.dimensions.length > 2) return fit(0.1);
  return fit(0.25);
}

export function candlestickFit(columns: readonly VizColumn[], _stats: ResultStats): Suitability {
  if (!columns.some(isTemporal))
    return misfit("Needs a time grouping and an open, high, low, and close.");
  const prices = columns.filter((column) => isNumber(column) && !isDimension(column));
  if (prices.length < 4) return misfit("Needs four numbers: an open, a high, a low, and a close.");
  return fit(priceColumns(columns) ? 0.85 : 0.1);
}

export function mapFit(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const latitude = columns.find(isLatitude);
  const longitude = columns.find(isLongitude);
  if (!latitude || !longitude) return misfit("Needs a latitude and a longitude.");
  const lat = statsOf(stats, latitude.name);
  const lon = statsOf(stats, longitude.name);
  const inRange =
    (typeof lat.min !== "number" || lat.min >= -90) &&
    (typeof lat.max !== "number" || lat.max <= 90) &&
    (typeof lon.min !== "number" || lon.min >= -180) &&
    (typeof lon.max !== "number" || lon.max <= 180);
  if (!inRange) return misfit("Needs latitudes from -90 to 90 and longitudes from -180 to 180.");
  return fit(0.85);
}

const PRICE_NAMES = {
  open: /^(open|opening)/i,
  high: /^(high|max)/i,
  low: /^(low|min)/i,
  close: /^(close|closing|last)/i,
} as const;

/** The numbers named for an open, high, low, and close, when all four are. */
export function priceColumns(
  columns: readonly VizColumn[],
): Record<keyof typeof PRICE_NAMES, string> | undefined {
  const numbers = columns.filter((column) => isNumber(column) && !isDimension(column));
  const found: Partial<Record<keyof typeof PRICE_NAMES, string>> = {};
  for (const key of Object.keys(PRICE_NAMES) as (keyof typeof PRICE_NAMES)[]) {
    const match = numbers.find(
      (column) => PRICE_NAMES[key].test(column.name) || PRICE_NAMES[key].test(column.displayName),
    );
    if (match) found[key] = match.name;
  }
  const { open, high, low, close } = found;
  return open && high && low && close ? { open, high, low, close } : undefined;
}
