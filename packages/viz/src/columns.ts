import { type ColumnEncoding, type QueryColumn, type TypeFamily, typeFamily } from "@novi/core";

/**
 * What charts need to know of a column, read from its description: what it
 * is for (grouping or measuring), what kind of values it holds, and how it
 * was made. Every definition asks these questions the same way.
 */

/** How a column's values travel, once a run has said (`ResultColumn.encoding`). */
interface Encoded {
  encoding?: ColumnEncoding | undefined;
}

/** A column's description, before or after a run: what definitions read. */
export type VizColumn = Pick<
  QueryColumn,
  | "name"
  | "reportedName"
  | "displayName"
  | "baseType"
  | "semanticType"
  | "kind"
  | "role"
  | "unit"
  | "binning"
  | "display"
  | "additive"
> &
  Encoded;

/** What a column's kind of values is read from: its base type, and how its values travel. */
type Typed = Pick<QueryColumn, "baseType"> & Encoded;

/**
 * The kind of values a column holds as charts read them: its base type's
 * family, however its values travel. Numbers a run sent as their digits
 * (whole numbers too large for a double) are numbers, drawn at the nearest
 * double and written and ordered by their digits (`exact.ts`).
 */
export function family(column: Typed): TypeFamily {
  return typeFamily(column.baseType);
}

export const isNumber = (column: Typed): boolean => family(column) === "number";

export const isTemporal = (column: Typed): boolean => family(column) === "temporal";

/** Something to group by: a grouping, or a raw column of a kind people group by. */
export const isDimension = (column: Pick<QueryColumn, "role">): boolean =>
  column.role === "dimension";

/** All groupings identifying a single result row, including those with no visual channel. */
export function rowDimensions(columns: readonly VizColumn[]): string[] {
  return columns.filter(isDimension).map(({ name }) => name);
}

/** Something to measure: a number that is not a grouping, a key, or a coordinate. */
export const isMeasure = (column: Pick<QueryColumn, "role"> & Typed): boolean =>
  column.role === "measure" && isNumber(column);

/** A dimension made by truncating a time, or holding times. */
export const isTimeDimension = (column: Pick<QueryColumn, "role"> & Typed): boolean =>
  isDimension(column) && isTemporal(column);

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

/** Whether a column's name, or the one people see, holds one of some words: "closed_at", "Closed at", "closedAt". */
export function isNamedBy(column: VizColumn, words: ReadonlySet<string>): boolean {
  return [column.name, column.displayName].some((name) => holdsWord(name, words));
}

/** Whether a text holds one of some words, whole: "This year", "thisYear", and "this_year" hold "this". */
export const holdsWord = (text: string, words: ReadonlySet<string>): boolean =>
  text
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .some((word) => words.has(word));

const COUNTRY = new Set(["country", "countries", "nation"]);

/** Names of countries: by its semantic type, or a name that says so. */
export const isCountry = (column: VizColumn): boolean =>
  isDimension(column) &&
  family(column) === "string" &&
  (column.semanticType === "country" ||
    (column.semanticType === undefined && isNamedBy(column, COUNTRY)));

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

/** Whether a result summarizes: whether the query grouped its rows or added them up. */
export const isSummary = (columns: readonly Pick<QueryColumn, "kind">[]): boolean =>
  columns.some((column) => column.kind === "aggregation" || column.kind === "breakout");

/**
 * Whether a query written by hand made the columns: they come named as the
 * database reported them, and nothing says which of them it grouped by and
 * which it added up.
 */
export const isHandWritten = (columns: readonly Pick<QueryColumn, "reportedName">[]): boolean =>
  columns.length > 0 && columns.every((column) => column.reportedName !== undefined);

const KEY = new Set(["id", "ids"]);

/** A number that names a thing rather than measures it, by its name: "id", "customer_id". */
export const isNamedAsKey = (column: VizColumn): boolean =>
  isNumber(column) && isNamedBy(column, KEY);

/** A number a summary (`columns`) has for each of its groups, which is no value of a row behind it. */
export const isSummed = (
  column: Pick<QueryColumn, "role">,
  columns: readonly Pick<QueryColumn, "kind">[],
): boolean => !isDimension(column) && isSummary(columns);

/** A column by name. */
export function columnNamed<C extends VizColumn>(
  columns: readonly C[],
  name: string | null | undefined,
): C | undefined {
  return name === null || name === undefined
    ? undefined
    : columns.find((column) => column.name === name);
}
