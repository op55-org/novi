import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.times.length === 0 || shape.numbers.length === 0) {
    return misfit("Needs a number grouped by a time unit, such as revenue by month.");
  }
  if (shape.dimensions.length > shape.times.length) {
    return misfit("Needs one row per period: group by time alone.");
  }
  if (shape.rows < 2) return misfit("Needs at least two periods to compare.");
  return fit(0.65);
}

/** Trend. Its icon is Lucide's "trending-up" (ISC License; see ../ICONS-LICENSE.txt). */
export const trend: VisualizationDefinition = {
  id: "trend",
  name: "Trend",
  icon: [
    ["path", { d: "M16 7h6v6" }],
    ["path", { d: "m22 7-8.5 8.5-5-5L2 17" }],
  ],
  group: GROUPS.numbers,
  skeleton: "number",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
};
