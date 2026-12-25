import { preferring } from "../../auto.ts";
import { isAdditive, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_ADDITIVE, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";
import { axesOf, binsAlong, MOST_ACROSS, MOST_UP } from "./axes.ts";

/** Rows past which points cover one another, and a scatter hides how many there are. */
const MANY_ROWS = 2000;

/** Rows under which a cell seldom holds two. */
const FEW_ROWS = 200;

/**
 * How well it fits a result: best of all, and drawn automatically, for two
 * numbers the query grouped into bins, which holds for any number of rows,
 * unless the bins reach so far that each would be too small to see; over a
 * scatter for more rows than points can show; and under it for fewer.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const [x, y] = axesOf(columns);
  if (x === undefined || y === undefined) {
    return misfit("Needs rows with two numbers, or two numbers grouped into bins.");
  }
  if (shape.summary) {
    if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
    if (!shape.measures.some(isAdditive)) return misfit(NEEDS_ADDITIVE);
    if (shape.dimensions.length > 2) return fit(0.3);
    if (binsAlong(x, stats) > MOST_ACROSS || binsAlong(y, stats) > MOST_UP) return fit(0.04);
    return preferring(fit(0.85), ["other"], columns, stats);
  }
  if (shape.rows < 3) return misfit("Needs at least three rows to show how two numbers relate.");
  return fit(shape.rows > MANY_ROWS ? 0.65 : shape.rows >= FEW_ROWS ? 0.3 : 0.06);
}

/** Density. Its icon is drawn for Novi (see ../ICONS-LICENSE.txt). */
export const density: VisualizationDefinition = {
  id: "density",
  name: "Density",
  icon: [
    ["path", { d: "M7.67 3.25 12 5.75v5l-4.33 2.5-4.33-2.5v-5z" }],
    ["path", { d: "M16.33 3.25l4.33 2.5v5l-4.33 2.5L12 10.75" }],
    ["path", { d: "M12 5.75l4.33-2.5" }],
    ["path", { d: "M7.67 13.25v5l4.33 2.5 4.33-2.5v-5" }],
  ],
  group: GROUPS.distributionAndRelation,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample(
    (shop) => shop.ordersByTotalAndDiscountBins(),
    "Orders by total and discount, in bins",
  ),
};
