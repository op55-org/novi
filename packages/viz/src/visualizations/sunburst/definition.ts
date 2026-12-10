import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, shapeOf, treemapFit } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const base = treemapFit(columns, stats, 3);
  if (!base.fits) return base;
  if (shape.names.length < 2)
    return misfit("Needs two or three groupings of names, one inside another.");
  return fit(0.4);
}

/** Sunburst. Its icon is Lucide's "sun" (ISC License; see ../ICONS-LICENSE.txt). */
export const sunburst: VisualizationDefinition = {
  id: "sunburst",
  name: "Sunburst",
  icon: [
    ["circle", { cx: "12", cy: "12", r: "4" }],
    ["path", { d: "M12 2v2" }],
    ["path", { d: "M12 20v2" }],
    ["path", { d: "m4.93 4.93 1.41 1.41" }],
    ["path", { d: "m17.66 17.66 1.41 1.41" }],
    ["path", { d: "M2 12h2" }],
    ["path", { d: "M20 12h2" }],
    ["path", { d: "m6.34 17.66-1.41 1.41" }],
    ["path", { d: "m19.07 4.93-1.41 1.41" }],
  ],
  group: GROUPS.partOfWhole,
  skeleton: "round",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByProduct(), "Revenue by product"),
};
