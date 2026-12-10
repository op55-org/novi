import { preferring } from "../../auto.ts";
import { isAdditive, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/** How well it fits a result: its cells show any measure, a number, a text, or a time. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (!columns.some((column) => column.role === "measure")) return misfit(NEEDS_NUMBER);
  if (shape.dimensions.length !== 2)
    return misfit("Needs exactly two groupings: one down, one across.");
  const measures = columns.filter((column) => column.role === "measure");
  return fit(measures.every(isAdditive) ? 0.6 : 0.45);
}

/** Pivot table. Its icon is Lucide's "table-2" (ISC License; see ../ICONS-LICENSE.txt). */
export const pivot: VisualizationDefinition = {
  id: "pivot",
  name: "Pivot table",
  icon: [
    ["path", { d: "M3 9h18" }],
    ["path", { d: "M9 3v18" }],
    ["rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" }],
  ],
  group: GROUPS.tables,
  skeleton: "rows",
  // Drawn automatically for two groupings of names a chart reads badly.
  suitability: (columns, stats) => preferring(fits(columns, stats), ["crosstab"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample(
    (shop) => shop.revenueByCategoryAndStatus(),
    "Orders and revenue by category and status",
  ),
};
