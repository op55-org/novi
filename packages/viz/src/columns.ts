import { type QueryColumn, type TypeFamily, typeFamily } from "@novi/core";

/**
 * What charts need to know of a column, read from its description: what it
 * is for (grouping or measuring), what kind of values it holds, and how it
 * was made. Every definition asks these questions the same way.
 */

/** A column's description, before or after a run: what definitions read. */
export type VizColumn = Pick<
  QueryColumn,
  | "name"
  | "displayName"
  | "baseType"
  | "semanticType"
  | "kind"
  | "role"
  | "unit"
  | "binning"
  | "display"
  | "additive"
>;

export const family = (column: Pick<QueryColumn, "baseType">): TypeFamily =>
  typeFamily(column.baseType);

export const isNumber = (column: Pick<QueryColumn, "baseType">): boolean =>
  family(column) === "number";

export const isTemporal = (column: Pick<QueryColumn, "baseType">): boolean =>
  family(column) === "temporal";

/** Something to group by: a grouping, or a raw column of a kind people group by. */
export const isDimension = (column: Pick<QueryColumn, "role">): boolean =>
  column.role === "dimension";

/** Something to measure: a number that is not a grouping, a key, or a coordinate. */
export const isMeasure = (column: Pick<QueryColumn, "role" | "baseType">): boolean =>
  column.role === "measure" && isNumber(column);

/** A dimension made by truncating a time, or holding times. */
export const isTimeDimension = (column: Pick<QueryColumn, "role" | "baseType">): boolean =>
  isDimension(column) && isTemporal(column);

/** A dimension holding names: text, booleans, or values people read as names. */
export const isCategoryDimension = (column: Pick<QueryColumn, "role" | "baseType">): boolean =>
  isDimension(column) && (family(column) === "string" || family(column) === "boolean");

/** A number grouped into bins of a width. */
export const isBinned = (column: Pick<QueryColumn, "binning">): boolean =>
  column.binning !== undefined;

const LATITUDE = /^(lat|latitude)$/i;
const LONGITUDE = /^(lon|lng|long|longitude)$/i;

/** A number of degrees north: by its semantic type, or a name that says so. */
export const isLatitude = (column: VizColumn): boolean =>
  isNumber(column) &&
  (column.semanticType === "latitude" ||
    (column.semanticType === undefined && LATITUDE.test(column.name)));

/** A number of degrees east: by its semantic type, or a name that says so. */
export const isLongitude = (column: VizColumn): boolean =>
  isNumber(column) &&
  (column.semanticType === "longitude" ||
    (column.semanticType === undefined && LONGITUDE.test(column.name)));

/**
 * Whether values of a column add up: an aggregation that says so (sums and
 * counts), or a raw number that is an amount rather than an identifier, a
 * coordinate, or a score.
 */
export function isAdditive(column: VizColumn): boolean {
  if (!isNumber(column)) return false;
  if (column.kind === "aggregation") return column.additive === true;
  if (column.kind === "breakout" || column.binning !== undefined) return false;
  return !NOT_ADDITIVE.has(column.semanticType ?? "");
}

const NOT_ADDITIVE = new Set([
  "key",
  "foreign-key",
  "latitude",
  "longitude",
  "percentage",
  "score",
  "postal-code",
]);

/** The columns of a result that a predicate accepts, in result order. */
export function columnsWhere<C extends VizColumn>(
  columns: readonly C[],
  accept: (column: C) => boolean,
): C[] {
  return columns.filter(accept);
}

/** A column by name. */
export function columnNamed<C extends VizColumn>(
  columns: readonly C[],
  name: string | null | undefined,
): C | undefined {
  return name === null || name === undefined
    ? undefined
    : columns.find((column) => column.name === name);
}
