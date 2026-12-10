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
import {
  axisGrouping,
  barsAlong,
  covering,
  distinct,
  fit,
  MAX_SERIES,
  misfit,
  NEEDS_NUMBER,
  seriesCount,
  shapeOf,
} from "../../suitability.ts";

/** Horizontal bars: best for many categories with long names. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const y = shape.names[0];
  if (!y) return misfit("Needs a grouping of names, such as a category, and a number to measure.");
  const along = axisGrouping(columns, stats, "row");
  const thin = along && barsAlong(along);
  if (thin) return misfit(thin);
  const covers = along && covering(columns, stats, along, true);
  if (covers) return misfit(covers);
  if (shape.dimensions.length > 2) return fit(0.15);
  // Split into more series than read well: offered, ranked low.
  if (along && seriesCount(columns, stats, along) > MAX_SERIES) return fit(0.2);
  const values = distinct(stats, y);
  if (values > 12 && values <= 60) return fit(0.85);
  if (values <= 12) return fit(0.6);
  return fit(0.3);
}

/** Row. Its icon is Lucide's "chart-bar" (ISC License; see ../ICONS-LICENSE.txt). */
export const row: VisualizationDefinition = {
  id: "row",
  name: "Row",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["path", { d: "M7 16h8" }],
    ["path", { d: "M7 11h12" }],
    ["path", { d: "M7 6h3" }],
  ],
  group: GROUPS.timeAndComparison,
  // Drawn automatically for a list of more names than bars read well.
  suitability: (columns, stats) => preferring(fits(columns, stats), ["many-names"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByProduct(), "Revenue by product"),
};
