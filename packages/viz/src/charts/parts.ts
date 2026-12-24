import { NoviError } from "@novi/core";
import { family, isDimension, type VizColumn } from "../columns.ts";
import { type IssueList, keptRows, rowsMeeting } from "../issues.ts";
import { isAdditiveMeasure, NEEDS_ADDITIVE } from "../suitability.ts";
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
 * Refuses to size parts by a measure that does not add up: a part's size
 * is its share of the sum of all of them, and a part of several rows is
 * their sum.
 */
export function requireAdditive(column: VizColumn): void {
  if (!isAdditiveMeasure(column)) throw new NoviError("unsupported", NEEDS_ADDITIVE);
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
): HercegTable {
  const kept = rowsMeeting(source, [{ column: measure, need: "zero-or-more" }], issues);
  return keptRows(source, kept, [...groupings, measure]);
}
