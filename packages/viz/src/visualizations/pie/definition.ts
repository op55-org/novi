import type { VizColumn } from "../../columns.ts";
import { isAdditive } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import {
  distinct,
  fit,
  misfit,
  NEEDS_ADDITIVE,
  NEEDS_NUMBER,
  shapeOf,
  zeroOrMore,
} from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  // Slices are shares of a whole: the measure adds up.
  const measure = shape.measures.find(isAdditive);
  if (!measure) return misfit(NEEDS_ADDITIVE);
  const slices = shape.names[0];
  if (!slices) return misfit("Needs a grouping of names, such as a category, to slice by.");
  if (shape.dimensions.length > 1) return misfit("Needs one grouping: a slice per value.");
  if (!zeroOrMore(stats, measure)) return misfit("Needs numbers that are zero or more.");
  const values = distinct(stats, slices);
  if (values <= 1) return misfit("Needs at least two values to compare.");
  if (values <= 6) return fit(0.6);
  if (values <= 12) return fit(0.4);
  return fit(0.15);
}

/** Pie. Its icon is Lucide's "chart-pie" (ISC License; see ../ICONS-LICENSE.txt). */
export const pie: VisualizationDefinition = {
  id: "pie",
  name: "Pie",
  icon: [
    [
      "path",
      {
        d: "M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z",
      },
    ],
    ["path", { d: "M21.21 15.89A10 10 0 1 1 8 2.83" }],
  ],
  group: GROUPS.partOfWhole,
  skeleton: "round",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByCategory(), "Revenue by category"),
};
