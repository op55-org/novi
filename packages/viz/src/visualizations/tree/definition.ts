import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, nestedNames, shapeOf } from "../../suitability.ts";

/**
 * How well it fits a result: under a treemap, for groupings that lie one
 * inside the other; low for those that cross, where every group branches
 * into the same names.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.names.length < 2) {
    return misfit(
      "Needs two groupings of names, one inside the other, such as category and product.",
    );
  }
  if (!shape.summary) return fit(0.05);
  return fit(nestedNames(columns, stats) === undefined ? 0.09 : 0.29);
}

/** Tree. Its icon is Lucide's "network" (ISC License; see ../ICONS-LICENSE.txt). */
export const tree: VisualizationDefinition = {
  id: "tree",
  name: "Tree",
  icon: [
    ["rect", { x: "16", y: "16", width: "6", height: "6", rx: "1" }],
    ["rect", { x: "2", y: "16", width: "6", height: "6", rx: "1" }],
    ["rect", { x: "9", y: "2", width: "6", height: "6", rx: "1" }],
    ["path", { d: "M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3" }],
    ["path", { d: "M12 12V8" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByProduct(), "Revenue by category and product"),
};
