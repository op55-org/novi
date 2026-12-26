import { isAdditive, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, shapeOf } from "../../suitability.ts";

/**
 * How well it fits a result: under a Sankey, which reads better where
 * nothing flows back, and lower still where rows name more than the two
 * ends of a link.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.names.length < 2) {
    return misfit("Needs two groupings of names: where links start, and where they go.");
  }
  const links = shape.summary && shape.dimensions.length === 2 && shape.measures.some(isAdditive);
  return fit(links ? 0.28 : 0.07);
}

/** Network. Its icon is Lucide's "chart-network" (ISC License; see ../ICONS-LICENSE.txt). */
export const network: VisualizationDefinition = {
  id: "network",
  name: "Network",
  icon: [
    ["path", { d: "m13.11 7.664 1.78 2.672" }],
    ["path", { d: "m14.162 12.788-3.324 1.424" }],
    ["path", { d: "m20 4-6.06 1.515" }],
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["circle", { cx: "12", cy: "6", r: "2" }],
    ["circle", { cx: "16", cy: "12", r: "2" }],
    ["circle", { cx: "9", cy: "15", r: "2" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.itemsBetweenShops(), "Items moved between shops"),
};
