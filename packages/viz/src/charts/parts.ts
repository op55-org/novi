import { NoviError } from "@novi/core";
import { family, isAdditive, isDimension, isNumber, type VizColumn } from "../columns.ts";
import { type IssueList, keptRows, type Need, rowsMeeting } from "../issues.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import { NEEDS_ADDITIVE } from "../suitability.ts";
import type { HercegTable } from "../table.ts";

/**
 * What the part-of-whole charts share: pies, funnels, treemaps, and
 * sunbursts draw groupings of names sized by a measure that is never
 * negative.
 */

/** A grouping of names: text or booleans. */
export const isNameGrouping = (column: VizColumn): boolean =>
  isDimension(column) && (family(column) === "string" || family(column) === "boolean");

/**
 * A number a part of a whole is sized by: a measure whose values add up,
 * since a part's size is its share of the sum of all of them (and a part
 * of several rows is their sum).
 */
export const isPartMeasure = (column: VizColumn): boolean =>
  column.role === "measure" && isNumber(column) && isAdditive(column);

/** The first measure that adds up. */
export function defaultMeasure(columns: readonly VizColumn[]): string | null {
  return columns.find(isPartMeasure)?.name ?? null;
}

/** Refuses to size parts by a measure that does not add up. */
export function requireAdditive(column: VizColumn): void {
  if (!isPartMeasure(column)) throw new NoviError("unsupported", NEEDS_ADDITIVE);
}

/** The groupings of names, fewest values first where `stats` says, up to `count`. */
export function nameGroupings(
  columns: readonly VizColumn[],
  stats: ResultStats,
  count: number,
): string[] {
  return columns
    .filter(isNameGrouping)
    .map((column, index) => ({
      name: column.name,
      index,
      distinct: statsOf(stats, column.name).distinct,
    }))
    .sort((a, b) => a.index - b.index)
    .slice(0, count)
    .map((entry) => entry.name);
}

/**
 * The rows a part-of-whole chart draws: those whose amount is a finite
 * number of zero or more (a part has no negative size, and one with no
 * amount has no size at all). The rest are counted in `issues`. A missing
 * grouping is no reason: it is the empty group. Returns the source table
 * when every row is drawn.
 */
export function partRows(
  source: HercegTable,
  groupings: readonly string[],
  measure: string,
  issues: IssueList,
  need: Need = "zero-or-more",
): HercegTable {
  const kept = rowsMeeting(source, [{ column: measure, need }], issues);
  return keptRows(source, kept, [...groupings, measure]);
}
