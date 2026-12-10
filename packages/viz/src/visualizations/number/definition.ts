import { preferring } from "../../auto.ts";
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
  if (shape.numbers.length === 0) return misfit("Needs a number to show.");
  if (shape.rows === 1 && shape.dimensions.length === 0)
    return fit(shape.measures.length === 1 ? 1 : 0.8);
  if (shape.rows === 1) return fit(0.5);
  return fit(0.1);
}

/** Number. Its icon is Lucide's "hash" (ISC License; see ../ICONS-LICENSE.txt). */
export const number: VisualizationDefinition = {
  id: "number",
  name: "Number",
  icon: [
    ["line", { x1: "4", x2: "20", y1: "9", y2: "9" }],
    ["line", { x1: "4", x2: "20", y1: "15", y2: "15" }],
    ["line", { x1: "10", x2: "8", y1: "3", y2: "21" }],
    ["line", { x1: "16", x2: "14", y1: "3", y2: "21" }],
  ],
  group: GROUPS.numbers,
  skeleton: "number",
  // Drawn automatically for one number.
  suitability: (columns, stats) => preferring(fits(columns, stats), ["one-number"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.totalRevenue(), "Revenue this year"),
};
