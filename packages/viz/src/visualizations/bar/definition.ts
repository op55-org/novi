import { preferring } from "../../auto.ts";
import { isBinned, isTemporal, type VizColumn } from "../../columns.ts";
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
  NEEDS_GROUPING,
  NEEDS_NUMBER,
  seriesCount,
  shapeOf,
} from "../../suitability.ts";

/** Vertical bars: best for a few categories. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const x = shape.dimensions[0];
  if (!x) return misfit(NEEDS_GROUPING);
  const along = axisGrouping(columns, stats, "bar");
  const thin = along && barsAlong(along);
  if (thin) return misfit(thin);
  const covers = along && covering(columns, stats, along, true);
  if (covers) return misfit(covers);
  if (shape.dimensions.length > 2) return fit(0.15);
  // Split into more series than read well: offered, ranked low.
  if (along && seriesCount(columns, stats, along) > MAX_SERIES) return fit(0.2);
  const values = distinct(stats, x);
  if (isTemporal(x)) return fit(0.7);
  if (isBinned(x)) return fit(0.6);
  if (values <= 12) return fit(0.9);
  if (values <= 40) return fit(0.55);
  return fit(0.2);
}

/** Bar. Its icon is Lucide's "chart-column" (ISC License; see ../ICONS-LICENSE.txt). */
export const bar: VisualizationDefinition = {
  id: "bar",
  name: "Bar",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["path", { d: "M18 17V9" }],
    ["path", { d: "M13 17V5" }],
    ["path", { d: "M8 17v-3" }],
  ],
  group: GROUPS.timeAndComparison,
  // Drawn automatically for a few names or numbers, or one period.
  suitability: (columns, stats) =>
    preferring(fits(columns, stats), ["one-period", "few-numbers", "few-names"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.ordersByStatus(), "Orders by status"),
};
