import { family, isMeasure, isNumber, type VizColumn } from "../columns.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import { shapeOf } from "../suitability.ts";

/**
 * What charts of how a number spreads in each group share (a box plot, a
 * violin): which columns group the rows, which number spreads, what each
 * takes when no one has chosen, and which results have neither.
 */

/** A grouping such a chart draws a shape for each value of: names that are not each row's own key. */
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
  if (shape.numbers.length === 0 || !columns.some(isSpreadGroup)) {
    return "Needs rows with a number and a grouping of names.";
  }
  return undefined;
}

/**
 * The grouping drawn when no one has chosen: one of a few values,
 * categories first, then the one with most values; else the first.
 */
export function spreadGroup(columns: readonly VizColumn[], stats: ResultStats): string | null {
  const candidates = columns
    .filter(isSpreadGroup)
    .map((column) => ({ column, values: statsOf(stats, column.name).distinct }))
    .filter(({ values }) => values >= 2 && values <= 20)
    .sort(
      (a, b) =>
        Number(b.column.semanticType === "category") -
          Number(a.column.semanticType === "category") || b.values - a.values,
    );
  return candidates[0]?.column.name ?? columns.find(isSpreadGroup)?.name ?? null;
}

/** The number drawn when no one has chosen: the measure with the most distinct values. */
export function spreadValue(columns: readonly VizColumn[], stats: ResultStats): string | null {
  const spread = columns
    .filter(isMeasure)
    .sort((a, b) => statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct);
  return (spread[0] ?? columns.find(isSpreadValue))?.name ?? null;
}
