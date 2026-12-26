import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { distinct, fit, misfit, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const spokes = shape.names.find((column) => {
    const values = distinct(stats, column);
    return values >= 3 && values <= 24;
  });
  if (!spokes) return misfit("Needs a grouping of names with 3 to 24 values for the spokes.");
  if (shape.dimensions.length > 2) return fit(0.1);
  return fit(0.25);
}

/** Radar. Its icon is Lucide's "radar" (ISC License; see ../ICONS-LICENSE.txt). */
export const radar: VisualizationDefinition = {
  id: "radar",
  name: "Radar",
  icon: [
    ["path", { d: "M19.07 4.93A10 10 0 0 0 6.99 3.34" }],
    ["path", { d: "M4 6h.01" }],
    ["path", { d: "M2.29 9.62A10 10 0 1 0 21.31 8.35" }],
    ["path", { d: "M16.24 7.76A6 6 0 1 0 8.23 16.67" }],
    ["path", { d: "M12 18h.01" }],
    ["path", { d: "M17.99 11.66A6 6 0 0 1 15.77 16.67" }],
    ["circle", { cx: "12", cy: "12", r: "2" }],
    ["path", { d: "m13.41 10.59 5.66-5.66" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "round",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByCategoryAndYear(), "Revenue by category and year"),
};
