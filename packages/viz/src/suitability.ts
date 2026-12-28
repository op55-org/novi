import {
  family,
  isAdditive,
  isDimension,
  isMeasure,
  isNumber,
  isSummary,
  isTemporal,
  isTimeDimension,
  type VizColumn,
} from "./columns.ts";
import type { Suitability } from "./contracts.ts";
import { ownValue } from "./records.ts";
import { oneRowAValue, type ResultStats, statsOf } from "./stats.ts";

/**
 * What visualizations' fits are written with: a result's shape, and the
 * tests and reasons several share. Each visualization's own fit is in its
 * definition. Fits are light and synchronous: the picker calls every one
 * as a result arrives.
 */

/**
 * A fit, its score held within (0, 1]: the picker lists higher scores
 * first. `automatic`, within [0, 1], says how strongly to draw the result
 * this way when no one has chosen; left out, never.
 */
export const fit = (score: number, automatic?: number): Suitability => ({
  fits: true,
  score: Math.max(0.01, Math.min(1, score)),
  ...(automatic !== undefined && automatic > 0
    ? { automatic: Math.max(0, Math.min(1, automatic)) }
    : {}),
});

/** A misfit, with the reason a person reads: what the result would need. */
export const misfit = (reason: string): Suitability => ({ fits: false, reason });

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

/** A result's columns sorted by what charts do with them, and its row count. */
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
    summary: isSummary(columns),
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
    // A value for each row is the most a grouping has: one without has fewer. Past what is counted
    // (`DISTINCT_CAP`) none is told to lie in another: saved charts' defaults are chosen by this.
    if (
      !statsOf(stats, inner.name).distinctCapped &&
      oneRowAValue(stats, inner.name) &&
      !oneRowAValue(stats, outer.name)
    ) {
      return { inner, outer };
    }
  }
  return undefined;
}

/** The reason given where a result has no number to measure. */
export const NEEDS_NUMBER = "Needs a number to measure.";
/** The reason given where a result has a number and no grouping to draw it along. */
export const NEEDS_GROUPING = "Needs a grouping, such as a date or a category.";

/**
 * The reason given where a visualization adds a measure up (a part of a
 * whole, a flow, a stack, a bin's height) and the result's measures do not
 * add up.
 */
export const NEEDS_ADDITIVE =
  "Needs a number that adds up, such as a count or a sum; averages and distinct counts do not.";

/**
 * Why a funnel of a measure that does not add up cannot draw its rows:
 * Herceg draws a step of several rows as their sum.
 */
export const ONE_ROW_PER_STEP =
  "Needs one row for each step: its number does not add up, so rows of one step cannot be combined.";

/** A measure that adds up: something to measure whose values are sums or counts. */
export const isAdditiveMeasure = (column: VizColumn): boolean =>
  isMeasure(column) && isAdditive(column);

/** How many values a column has (0 for none), up to the statistics' cap. */
export function distinct(stats: ResultStats, column: VizColumn | undefined): number {
  return column ? statsOf(stats, column.name).distinct : 0;
}

/** Whether a column's numbers are all zero or more. */
export function zeroOrMore(stats: ResultStats, column: VizColumn | undefined): boolean {
  if (!column) return false;
  const { min } = statsOf(stats, column.name);
  return min === null || (typeof min === "number" && min >= 0);
}

/** The charts drawn along an x axis and a value axis. */
export type AxisChart = "line" | "area" | "bar" | "row" | "combo";

/**
 * The grouping a chart along an axis draws along by default: for bars,
 * the values within another grouping (products, not their categories);
 * else a time grouping (not for rows, which read names); else the first
 * grouping of names for rows; else the first grouping, or the first time
 * column.
 */
export function axisGrouping(
  columns: readonly VizColumn[],
  stats: ResultStats,
  kind: AxisChart,
): VizColumn | undefined {
  const dimensions = columns.filter(isDimension);
  const nested = kind === "bar" || kind === "row" ? nestedNames(columns, stats) : undefined;
  if (nested) return nested.inner;
  // Bars stand only where they have room (`barsAlong`).
  const room = (column: VizColumn) =>
    kind === "line" || kind === "area" || barsAlong(column) === undefined;
  if (kind !== "row") {
    const time = dimensions.find((column) => isTimeDimension(column) && room(column));
    if (time) return time;
  }
  const named = dimensions.find((column) => !isTemporal(column));
  if (kind === "row" && named) return named;
  return dimensions.find(room) ?? dimensions[0] ?? columns.find(isTemporal);
}

/** Why bars cannot stand at single times. */
const BARS_BY_UNIT =
  "Needs times grouped by a unit, such as by day: a bar at each single time is too thin to see.";

/**
 * Why bars along `x` would not be seen, or undefined where they would.
 * Herceg makes bars along times as wide as the two closest times allow, so
 * along single times (a time grouped by no unit, or a column of the rows
 * as they are) two rows a moment apart leave every bar no width.
 */
export function barsAlong(x: VizColumn): string | undefined {
  return isTemporal(x) && x.unit === undefined ? BARS_BY_UNIT : undefined;
}

/**
 * Whether each row has a place of its own along `x`, however many places
 * there are: no two rows share a value. Rows with none share the empty
 * group's place along names; along times and numbers they are not drawn
 * (and are counted), so take none.
 */
export function onePerPlace(stats: ResultStats, x: VizColumn): boolean {
  // Statistics made without rows know nothing of the values: as grouped.
  if (ownValue(stats.columns, x.name) === undefined) return true;
  const own = statsOf(stats, x.name);
  const named = family(x) === "string" || family(x) === "boolean";
  return own.unique && (!named || Math.round(own.missing * stats.rowCount) <= 1);
}

/**
 * Whether a column holds exactly `count` values, rows with none apart.
 * Statistics made without rows know nothing of the values: it may.
 */
export function holdsValues(stats: ResultStats, column: VizColumn, count: number): boolean {
  const own = stats.columns[column.name];
  return own === undefined || (!own.distinctCapped && own.distinct === count);
}

/**
 * The grouping whose two values a chart compares for each value of `x`
 * (last year's and this year's of each product): the result's only other
 * one, where it holds just two, and some value of `x` has a number at both,
 * in one row each. Undefined where there is none to compare by.
 */
export function comparedBy(
  columns: readonly VizColumn[],
  stats: ResultStats,
  x: VizColumn,
): VizColumn | undefined {
  const others = columns.filter((column) => isDimension(column) && column.name !== x.name);
  const [other] = others;
  if (other === undefined || others.length > 1 || stats.uniqueGroups === false) return undefined;
  if (!holdsValues(stats, other, 2)) return undefined;
  const paired = stats.pairs === undefined || ownValue(stats.pairs, other.name) !== undefined;
  return paired ? other : undefined;
}

/** Why a chart along an axis would draw three groupings over each other. */
const TWO_GROUPINGS =
  "Needs two groupings at most, one along the axis and one to split by: its rows would be drawn over each other.";
/** Why a chart along an axis would split by a time grouping, which it does not. */
const SPLIT_BY_NAMES =
  "Needs a second grouping that is not a time, to split by: its rows would be drawn over each other.";
/** Why a chart along an axis would draw rows sharing a place over each other. */
export const ONE_ROW_PER_PLACE =
  "Needs one row for each value along the axis: summarize the rows by it first.";

/**
 * Why a chart along `x` would draw rows over each other (bars covering
 * bars, a line doubling back), or undefined where it would not: each row
 * has a place of its own along `x`, or each has one along `x` and one
 * more grouping (not a time), which splits its numbers into series, a
 * series for each number and value (`split`: the chart splits; a combo
 * does not).
 */
export function covering(
  columns: readonly VizColumn[],
  stats: ResultStats,
  x: VizColumn,
  split: boolean,
): string | undefined {
  if (onePerPlace(stats, x)) return undefined;
  const shape = shapeOf(columns, stats);
  if (stats.uniqueGroups === false) return ONE_ROW_PER_PLACE;
  if (shape.dimensions.length > 2) return TWO_GROUPINGS;
  const other = shape.dimensions.find((column) => column !== x);
  if (!split || other === undefined) return ONE_ROW_PER_PLACE;
  if (isTemporal(other)) return SPLIT_BY_NAMES;
  return undefined;
}

/**
 * How many series a chart along `x` split by the result's other grouping
 * draws: a series for each of its numbers and that grouping's values.
 * Past `MAX_SERIES` such a chart reads badly, and fits less well.
 */
export function seriesCount(
  columns: readonly VizColumn[],
  stats: ResultStats,
  x: VizColumn,
): number {
  const shape = shapeOf(columns, stats);
  const split = shape.dimensions.find((column) => column !== x);
  if (split === undefined) return shape.measures.length;
  const own = statsOf(stats, split.name);
  const values = own.distinct + (own.missing > 0 ? 1 : 0);
  return values * Math.max(1, shape.measures.length);
}

/** A chart of more series than this reads badly: the picker ranks it low. */
export const MAX_SERIES = 20;

/** Line and area: best over time. */
export function lineFit(
  columns: readonly VizColumn[],
  stats: ResultStats,
  area = false,
): Suitability {
  const shape = shapeOf(columns, stats);
  // A grouping of numbers stands along the axis; it is not what a line draws.
  if (!shape.measures.length && shape.numbers.every(isDimension)) return misfit(NEEDS_NUMBER);
  const x = shape.times[0] ?? shape.dimensions[0];
  if (!x) {
    const time = columns.find(isTemporal);
    if (!shape.summary && time && onePerPlace(stats, time)) return fit(0.25);
    if (!shape.summary && time) return misfit(ONE_ROW_PER_PLACE);
    return misfit(NEEDS_GROUPING);
  }
  if (shape.rows < 2) return misfit("Needs at least two rows to draw a line.");
  const covers = covering(columns, stats, x, true);
  if (covers) return misfit(covers);
  const others = shape.dimensions.filter((column) => column !== x);
  if (others.length > 1) return fit(0.15);
  if (seriesCount(columns, stats, x) > MAX_SERIES) return fit(0.2);
  const penalty = area ? 0.15 : 0;
  if (isTemporal(x)) return fit(0.95 - penalty);
  if (isNumber(x)) return fit(0.5 - penalty);
  return fit(0.35 - penalty);
}

/** Treemaps and sunbursts: a number to size by, in up to `levels` groupings of names. */
export function treemapFit(
  columns: readonly VizColumn[],
  stats: ResultStats,
  levels = 2,
): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  // A group's size is the sum of what it holds.
  const measure = shape.measures.find(isAdditive);
  if (!measure) return misfit(NEEDS_ADDITIVE);
  if (shape.names.length === 0) return misfit("Needs a grouping of names, such as a category.");
  if (!zeroOrMore(stats, measure)) return misfit("Needs numbers that are zero or more.");
  if (shape.dimensions.length > levels) return fit(0.1);
  return fit(shape.names.length >= 2 ? 0.5 : 0.3);
}

/**
 * A grouping a box plot or a violin draws a shape for each value of: names
 * that are not each row's own key.
 */
export const isSpreadGroup = (column: VizColumn): boolean =>
  (family(column) === "string" || family(column) === "boolean") && column.semanticType !== "key";

/** A number whose values spread: not a key, which names rows. */
export const isSpreadValue = (column: VizColumn): boolean =>
  isNumber(column) && column.semanticType !== "key";

/**
 * Why a result cannot show how a number spreads in each group, or
 * undefined where it can. A summary has one number for each group, whose
 * spread is lost: `summary` says so in the chart's own words.
 */
export function needsSpread(
  columns: readonly VizColumn[],
  stats: ResultStats,
  summary: string,
): string | undefined {
  const shape = shapeOf(columns, stats);
  if (shape.summary && columns.some((column) => column.kind === "aggregation")) {
    return summary;
  }
  const grouped = columns.some(isSpreadGroup);
  if (shape.numbers.length === 0) {
    return grouped
      ? "Needs rows with a number."
      : "Needs rows with a number and a grouping of names.";
  }
  return grouped ? undefined : "Needs rows with a grouping of names.";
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
