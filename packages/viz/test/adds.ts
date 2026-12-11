import { type ResultColumn, typeFamily } from "@novi/core";

/**
 * Whether a column's numbers add up, by the suite's own account of the
 * product's rule, not production's (`isAdditive`): a summary adds up where
 * the query says it does (a sum or a count, `additive`); a grouping or a
 * bin of one never; a number of rows does, unless it says where or what a
 * row is (a key, a postal code, a place's coordinate) or a share of a
 * whole (a percentage, a score). Text and times never add up.
 */
export function addsUp(
  column: Pick<ResultColumn, "baseType" | "kind" | "additive" | "binning" | "semanticType">,
): boolean {
  if (typeFamily(column.baseType) !== "number") return false;
  if (column.kind === "aggregation") return column.additive === true;
  if (column.kind === "breakout" || column.binning !== undefined) return false;
  return !NEVER.has(column.semanticType ?? "");
}

const NEVER = new Set([
  "key",
  "foreign-key",
  "postal-code",
  "latitude",
  "longitude",
  "percentage",
  "score",
]);
