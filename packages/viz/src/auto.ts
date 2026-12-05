import {
  family,
  isBinned,
  isLatitude,
  isLongitude,
  isNumber,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
import type { Suitability } from "./contracts.ts";
import { type ResultStats, statsOf } from "./stats.ts";
import { nestedNames, shapeOf } from "./suitability.ts";

/**
 * What the automatic choice reads of a result. A question draws as
 * "automatic" until someone picks a visualization: the chart a person
 * would most likely draw by hand, so a new question is already the right
 * chart for its data. The registry draws a result as the fitting
 * visualization that asks most strongly to (`fit(score, automatic)`);
 * each definition says how strongly from what the result is, read here.
 * Nothing here names a visualization.
 *
 * | Kind | The result |
 * | --- | --- |
 * | `rows` | Rows, not a summary, or a summary with nothing to measure |
 * | `one-number` | One number in one row, with no grouping |
 * | `numbers` | Numbers with no grouping, otherwise |
 * | `places` | Latitude and longitude groupings, and at most one more |
 * | `periods` | A time grouping with two rows or more, alone or with a split of up to 12 values and one number |
 * | `one-period` | A time grouping with one row |
 * | `bins` | A grouping into bins |
 * | `few-numbers` | A grouping of numbers with up to 40 values |
 * | `many-numbers` | A grouping of numbers with more |
 * | `few-names` | A grouping of up to 12 names; values within others (products in categories), up to 12, with one number; two groupings of names, up to 30 down and 12 across, with one number |
 * | `many-names` | A grouping of up to 60 names; values within others, up to 60, with one number |
 * | `crosstab` | Two groupings of names otherwise, each value within neither |
 * | `other` | Anything else: three groupings or more, or more names than a chart reads well |
 */
export type ResultKind =
  | "rows"
  | "one-number"
  | "numbers"
  | "places"
  | "periods"
  | "one-period"
  | "bins"
  | "few-numbers"
  | "many-numbers"
  | "few-names"
  | "many-names"
  | "crosstab"
  | "other";

/** How strongly a built-in visualization asks to draw the kinds of result it is for. */
export const PREFERRED = 0.9;

/** How strongly the table asks to draw any result: what is drawn where nothing else asks. */
export const FALLBACK = 0.05;

/** Values a grouping splits bars or lines into at most; past it a grouping reads better as a list. */
const FEW = 12;
/** Values a list of bars reads well with at most; past it, a table. */
const MANY = 60;
/** A grouping of numbers draws as bars with up to this many values, else as a line. */
const NUMBER_BARS = 40;
/** Rows of bars split by a second grouping, at most. */
const SPLIT_ROWS = 30;

/** What a result is, as the automatic choice reads it (see `ResultKind`). */
export function resultKind(columns: readonly VizColumn[], stats: ResultStats): ResultKind {
  const shape = shapeOf(columns, stats);
  if (!shape.summary || shape.measures.length === 0) return "rows";
  const { dimensions, measures } = shape;
  if (dimensions.length === 0) {
    return stats.rowCount === 1 && measures.length === 1 ? "one-number" : "numbers";
  }

  if (dimensions.some(isLatitude) && dimensions.some(isLongitude) && dimensions.length <= 3) {
    return "places";
  }

  const values = (column: VizColumn | undefined) =>
    column ? statsOf(stats, column.name).distinct : 0;
  const named = (column: VizColumn) => family(column) === "string" || family(column) === "boolean";

  if (dimensions.length === 1) {
    const [x] = dimensions;
    if (!x) return "other";
    if (isTemporal(x)) return stats.rowCount >= 2 ? "periods" : "one-period";
    if (isBinned(x)) return "bins";
    if (isNumber(x)) return values(x) <= NUMBER_BARS ? "few-numbers" : "many-numbers";
    if (named(x)) {
      if (values(x) <= FEW) return "few-names";
      if (values(x) <= MANY) return "many-names";
    }
    return "other";
  }

  if (dimensions.length === 2) {
    const time = dimensions.find(isTemporal);
    const other = dimensions.find((column) => column !== time);
    if (measures.length === 1 && time && other && values(other) <= FEW) return "periods";
    const [first, second] = dimensions;
    if (first && second && named(first) && named(second)) {
      // A product within its category: a list of products, not a crosstab.
      const nested = nestedNames(columns, stats);
      if (nested) {
        const count = values(nested.inner);
        if (measures.length > 1 || count > MANY) return "other";
        return count <= FEW ? "few-names" : "many-names";
      }
      if (measures.length === 1 && values(second) <= FEW && values(first) <= SPLIT_ROWS) {
        return "few-names";
      }
      return "crosstab";
    }
  }
  return "other";
}

/**
 * A fit that asks to draw the result automatically, at `strength`, where
 * the result is one of `kinds`; a misfit, or a fit for another kind, as it
 * is.
 */
export function preferring(
  suitability: Suitability,
  kinds: readonly ResultKind[],
  columns: readonly VizColumn[],
  stats: ResultStats,
  strength = PREFERRED,
): Suitability {
  if (!suitability.fits || !kinds.includes(resultKind(columns, stats))) return suitability;
  return { ...suitability, automatic: strength };
}
