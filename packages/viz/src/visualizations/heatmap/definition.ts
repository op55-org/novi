import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  if (shape.dimensions.length !== 2)
    return misfit("Needs exactly two groupings: one across, one down.");
  return fit(0.5);
}

/** Heatmap. Its icon is Lucide's "grid-3x3" (ISC License; see ../ICONS-LICENSE.txt). */
export const heatmap: VisualizationDefinition = {
  id: "heatmap",
  name: "Heatmap",
  icon: [
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
    ["path", { d: "M3 9h18" }],
    ["path", { d: "M3 15h18" }],
    ["path", { d: "M9 3v18" }],
    ["path", { d: "M15 3v18" }],
  ],
  group: GROUPS.distributionAndRelation,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.ordersByWeekdayAndHour(), "Orders by weekday and hour"),
};
