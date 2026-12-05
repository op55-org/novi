import {
  family,
  isBinned,
  isLatitude,
  isLongitude,
  isNumber,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
import type { BuiltinId } from "./definitions.ts";
import { type ResultStats, statsOf } from "./stats.ts";
import { nestedNames, shapeOf } from "./suitability.ts";

/** Series a chart splits into by default at most; past it a grouping reads better as a table. */
const MAX_AUTO_SERIES = 12;

/**
 * The visualization a question gets until someone picks one: the chart a
 * person would most likely draw by hand, so a new question is already the
 * right chart for its data.
 *
 * | The result | Gets |
 * | --- | --- |
 * | Rows, not a summary | Table |
 * | One number | Number |
 * | Latitude and longitude groupings | Map of points |
 * | A time grouping (and a split of a few values) | Line |
 * | A grouping into bins | Histogram |
 * | A grouping of up to 12 names | Bar |
 * | A grouping of up to 60 names | Row |
 * | Two groupings of names, one inside the other (products in categories) | Bar or Row of the inner one, colored by the outer |
 * | Two groupings of names, the second with up to 12 values | Bar, split |
 * | Two groupings of names otherwise, or with several numbers | Pivot |
 * | Anything else | Table |
 */
export function autoVisualization(columns: readonly VizColumn[], stats: ResultStats): BuiltinId {
  const shape = shapeOf(columns, stats);
  if (!shape.summary || shape.measures.length === 0) return "table";
  const { dimensions, measures } = shape;
  if (dimensions.length === 0)
    return stats.rowCount === 1 && measures.length === 1 ? "number" : "table";

  const latitude = dimensions.find(isLatitude);
  const longitude = dimensions.find(isLongitude);
  if (latitude && longitude && dimensions.length <= 3) return "map";

  const values = (column: VizColumn | undefined) =>
    column ? statsOf(stats, column.name).distinct : 0;
  const named = (column: VizColumn) => family(column) === "string" || family(column) === "boolean";

  if (dimensions.length === 1) {
    const [x] = dimensions;
    if (!x) return "table";
    if (isTemporal(x)) return stats.rowCount >= 2 ? "line" : "bar";
    if (isBinned(x)) return "histogram";
    if (isNumber(x)) return values(x) <= 40 ? "bar" : "line";
    if (named(x)) {
      if (values(x) <= MAX_AUTO_SERIES) return "bar";
      if (values(x) <= 60) return "row";
    }
    return "table";
  }

  if (dimensions.length === 2) {
    const time = dimensions.find(isTemporal);
    const other = dimensions.find((column) => column !== time);
    if (measures.length === 1 && time && other && values(other) <= MAX_AUTO_SERIES) return "line";
    const [first, second] = dimensions;
    if (first && second && named(first) && named(second)) {
      // A product within its category: a list of products, not a crosstab.
      const nested = nestedNames(columns, stats);
      if (nested) {
        const count = values(nested.inner);
        if (measures.length > 1 || count > 60) return "table";
        return count <= MAX_AUTO_SERIES ? "bar" : "row";
      }
      if (measures.length === 1 && values(second) <= MAX_AUTO_SERIES && values(first) <= 30) {
        return "bar";
      }
      return "pivot";
    }
  }
  return "table";
}
