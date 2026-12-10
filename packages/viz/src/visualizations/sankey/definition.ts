import type { VizColumn } from "../../columns.ts";
import { isAdditive } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_ADDITIVE, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  // A node is as large as the flows into and out of it add up to.
  if (!shape.measures.some(isAdditive)) return misfit(NEEDS_ADDITIVE);
  if (shape.names.length < 2)
    return misfit("Needs two groupings of names: where flows start, and where they go.");
  return fit(shape.dimensions.length === 2 ? 0.3 : 0.1);
}

/** Sankey. Its icon is Lucide's "waypoints" (ISC License; see ../ICONS-LICENSE.txt). */
export const sankey: VisualizationDefinition = {
  id: "sankey",
  name: "Sankey",
  icon: [
    ["path", { d: "m10.586 5.414-5.172 5.172" }],
    ["path", { d: "m18.586 13.414-5.172 5.172" }],
    ["path", { d: "M6 12h12" }],
    ["circle", { cx: "12", cy: "20", r: "2" }],
    ["circle", { cx: "12", cy: "4", r: "2" }],
    ["circle", { cx: "20", cy: "12", r: "2" }],
    ["circle", { cx: "4", cy: "12", r: "2" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample(
    (shop) => shop.ordersByChannelAndCategory(),
    "Orders from each channel to each category",
  ),
};
