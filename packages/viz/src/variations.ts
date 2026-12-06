import { isDimension, isMeasure, isNumber, type VizColumn } from "./columns.ts";
import type { StoredSettings } from "./contracts.ts";
import { type ResultStats, statsOf } from "./stats.ts";

/**
 * Settings worth trying (`VisualizationImplementation.variations`), made
 * from a result's values, so an end falls inside them, past them, or where
 * a scale cannot have it.
 */

/** The least and most of a column's values, and their middle; undefined without one. */
export function spanOf(
  stats: ResultStats,
  name: string | undefined,
): { low: number; high: number; mid: number } | undefined {
  if (name === undefined) return undefined;
  const { min, max } = statsOf(stats, name);
  if (typeof min !== "number" || typeof max !== "number") return undefined;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return undefined;
  return { low: min, high: max, mid: (min + max) / 2 };
}

/** The first number a chart would measure: a measure, else any number that is not a grouping. */
export function firstMeasure(columns: readonly VizColumn[]): string | undefined {
  const numbers = columns.filter((column) => isNumber(column) && !isDimension(column));
  return (numbers.find(isMeasure) ?? numbers[0])?.name;
}

/**
 * Ends of a value axis to try (`yMin`, `yMax`, and `yScale` where it can
 * be logarithmic) over a measure's span: each end alone inside the values,
 * both around their lower half, an end past every value, ends that do not
 * rise, and on a logarithmic axis an end alone and an end at zero.
 */
export function endsToTry(
  span: { low: number; high: number; mid: number } | undefined,
  log: boolean,
): StoredSettings[] {
  const { low, high, mid } = span ?? { low: 0, high: 1, mid: 0.5 };
  const tried: StoredSettings[] = [
    { yMax: mid },
    { yMin: mid },
    { yMin: Math.min(0, low), yMax: mid },
    { yMin: high + Math.abs(high) + 1 },
    { yMin: high, yMax: low },
  ];
  if (log) {
    tried.push(
      { yScale: "log", yMax: mid > 0 ? mid : 1 },
      { yScale: "log", yMin: 0 },
      { yScale: "log", yMin: -1, yMax: high > 0 ? high * 2 : 10 },
    );
  }
  return tried;
}
