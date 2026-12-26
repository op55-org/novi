import { isCountry, isMeasure, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/**
 * How well it fits a result: names of countries and a number. Never drawn
 * of itself: bars compare the same numbers more exactly, and a person who
 * asks where picks the map.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  if (!columns.some(isCountry)) return misfit("Needs a grouping by country.");
  if (!columns.some(isMeasure)) return misfit(NEEDS_NUMBER);
  return fit(shapeOf(columns, stats).dimensions.length === 1 ? 0.7 : 0.3);
}

/** Map of countries: a number for each country. Its icon is Lucide's "earth" (see ../ICONS-LICENSE.txt). */
export const countries: VisualizationDefinition = {
  id: "countries",
  name: "Map of countries",
  icon: [
    ["path", { d: "M21.54 15H17a2 2 0 0 0-2 2v4.54" }],
    [
      "path",
      {
        d: "M7 3.34V5a3 3 0 0 0 3 3a2 2 0 0 1 2 2c0 1.1.9 2 2 2a2 2 0 0 0 2-2c0-1.1.9-2 2-2h3.17",
      },
    ],
    ["path", { d: "M11 21.95V18a2 2 0 0 0-2-2a2 2 0 0 1-2-2v-1a2 2 0 0 0-2-2H2.05" }],
    ["circle", { cx: "12", cy: "12", r: "10" }],
  ],
  group: GROUPS.flowAndOther,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: async () => (await import("./example.ts")).example(),
};
