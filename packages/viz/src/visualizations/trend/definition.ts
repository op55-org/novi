import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, onePerPlace, shapeOf } from "../../suitability.ts";

/** Why a trend does not fit a result whose periods are not one row each. */
export const ONE_ROW_PER_PERIOD = "Needs one row per period: group by one time unit alone.";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.times.length === 0 || shape.numbers.length === 0) {
    return misfit("Needs a number grouped by a time unit, such as revenue by month.");
  }
  // Each period is compared with the one before: a second grouping, or a
  // period on several rows, would compare a period with itself. However
  // many come before, the last has one before it.
  const [time] = shape.times;
  if (shape.dimensions.length > 1 || !time || !onePerPlace(stats, time)) {
    return misfit(ONE_ROW_PER_PERIOD);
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
  example: shopExample((shop) => shop.revenueTrend(), "Revenue by month"),
};
