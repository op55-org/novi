import { preferring } from "../../auto.ts";
import { isAdditive, isBinned, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, NEEDS_ADDITIVE, NEEDS_NUMBER, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const binned = columns.find(isBinned);
  if (binned) {
    // A bin's height is the sum of its rows' counts or amounts.
    if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
    if (!shape.measures.some(isAdditive)) return misfit(NEEDS_ADDITIVE);
    return fit(shape.dimensions.length === 1 ? 0.85 : 0.3);
  }
  if (shape.summary || shape.numbers.length === 0) {
    return misfit("Needs numbers grouped into bins, or rows with a number to bin.");
  }
  return shape.rows >= 10 ? fit(0.4) : misfit("Needs at least ten rows to bin.");
}

/** Histogram. Its icon is Lucide's "chart-column-big" (ISC License; see ../ICONS-LICENSE.txt). */
export const histogram: VisualizationDefinition = {
  id: "histogram",
  name: "Histogram",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["rect", { x: "15", y: "5", width: "4", height: "12", rx: "1" }],
    ["rect", { x: "7", y: "8", width: "4", height: "9", rx: "1" }],
  ],
  group: GROUPS.distributionAndRelation,
  // Drawn automatically for a grouping into bins.
  suitability: (columns, stats) => preferring(fits(columns, stats), ["bins"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.ordersByTotalBins(), "Orders by total, in $20 bins"),
};
