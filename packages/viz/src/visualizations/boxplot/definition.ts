import { needsSpread } from "../../charts/spread.ts";
import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const needs = needsSpread(
    columns,
    stats,
    "Needs rows, not a summary: each box shows how one group's values spread.",
  );
  if (needs !== undefined) return misfit(needs);
  return fit(stats.rowCount >= 20 ? 0.35 : 0.1);
}

/** Box plot. Its icon is Lucide's "align-vertical-space-around" (ISC License; see ../ICONS-LICENSE.txt). */
export const boxplot: VisualizationDefinition = {
  id: "boxplot",
  name: "Box plot",
  icon: [
    ["rect", { width: "10", height: "6", x: "7", y: "9", rx: "2" }],
    ["path", { d: "M22 20H2" }],
    ["path", { d: "M22 4H2" }],
  ],
  group: GROUPS.distributionAndRelation,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.rawOrders(400), "400 orders"),
};
