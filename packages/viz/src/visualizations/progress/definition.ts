import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.numbers.length === 0) return misfit("Needs a number to show against a goal.");
  return fit(shape.rows === 1 ? 0.45 : 0.1);
}

/** Progress. Its icon is Lucide's "goal" (ISC License; see ../ICONS-LICENSE.txt). */
export const progress: VisualizationDefinition = {
  id: "progress",
  name: "Progress",
  icon: [
    ["path", { d: "M12 13V2l8 4-8 4" }],
    ["path", { d: "M20.561 10.222a9 9 0 1 1-12.55-5.29" }],
    ["path", { d: "M8.002 9.997a5 5 0 1 0 8.9 2.02" }],
  ],
  group: GROUPS.numbers,
  skeleton: "number",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.totalRevenue(), "Revenue this year", { goal: 1_500_000 }),
};
