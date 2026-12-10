import { isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { barsAlong, covering, fit, misfit, NEEDS_GROUPING, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length < 2)
    return misfit("Needs two numbers to measure, such as revenue and orders.");
  const x = shape.times[0] ?? shape.dimensions[0];
  if (!x) return misfit(NEEDS_GROUPING);
  const thin = barsAlong(x);
  if (thin) return misfit(thin);
  if (shape.dimensions.length > 1)
    return misfit("Needs one grouping: each number is drawn once per value.");
  const covers = covering(columns, stats, x, false);
  if (covers) return misfit(covers);
  return fit(isTemporal(x) ? 0.7 : 0.5);
}

/** Combo. Its icon is Lucide's "chart-no-axes-combined" (ISC License; see ../ICONS-LICENSE.txt). */
export const combo: VisualizationDefinition = {
  id: "combo",
  name: "Combo",
  icon: [
    ["path", { d: "M12 16v5" }],
    ["path", { d: "M16 14.639V21" }],
    ["path", { d: "M20 10.656V21" }],
    ["path", { d: "m22 3-8.646 8.646a.5.5 0 0 1-.708 0L9.354 8.354a.5.5 0 0 0-.707 0L2 15" }],
    ["path", { d: "M4 18.463V21" }],
    ["path", { d: "M8 14.656V21" }],
  ],
  group: GROUPS.timeAndComparison,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByMonth(), "Revenue and orders by month", {
    y: ["sum_total", "count"],
  }),
};
