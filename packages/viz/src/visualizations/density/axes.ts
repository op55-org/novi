import type { VizColumn } from "../../columns.ts";
import { acceptsColumn, type ColumnFilter } from "../../panel.ts";
import { type ResultStats, statsOf } from "../../stats.ts";

/**
 * What an axis takes, for the fit, the settings, and the pickers alike: a
 * number of each row, which is cut into cells here, or one the query put
 * in bins. Not a key, which names rows: how many lie near one another says
 * nothing. Nor a number a summary has for each of its groups: cells of
 * those would count groups, and no range of them says the rows behind one.
 */
export const AXIS: ColumnFilter = {
  families: ["number"],
  binnable: true,
  exceptSummed: true,
  exceptSemanticTypes: ["key", "foreign-key"],
};

/** The columns of a result an axis takes, in its order. */
export const axesOf = (columns: readonly VizColumn[]): VizColumn[] =>
  columns.filter((column) => acceptsColumn(AXIS, column, columns));

/** The most cells across a person may ask for, some four pixels each on a page. */
export const MOST_ACROSS = 200;

/** The most cells up that can still be told apart on a page, which is half as high as wide. */
export const MOST_UP = 120;

/** How many of the query's bins a column's values reach over, empty ones among them. */
export function binsAlong(column: VizColumn, stats: ResultStats): number {
  const { min, max } = statsOf(stats, column.name);
  if (column.binning === undefined || typeof min !== "number" || typeof max !== "number") return 0;
  return Math.round((max - min) / column.binning.width) + 1;
}
