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
  if (shape.numbers.length === 0) return misfit("Needs a number to show on a dial.");
  return fit(shape.rows === 1 ? 0.4 : 0.1);
}

/** Gauge. Its icon is Lucide's "gauge" (ISC License; see ../ICONS-LICENSE.txt). */
export const gauge: VisualizationDefinition = {
  id: "gauge",
  name: "Gauge",
  icon: [
    ["path", { d: "m12 14 4-4" }],
    ["path", { d: "M3.34 19a10 10 0 1 1 17.32 0" }],
  ],
  group: GROUPS.numbers,
  skeleton: "round",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
};
