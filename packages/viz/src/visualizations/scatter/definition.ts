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
  if (shape.numbers.length < 2) return misfit("Needs two numbers: one across, one up.");
  if (shape.rows < 3) return misfit("Needs at least three rows to show how two numbers relate.");
  return fit(shape.summary ? (shape.measures.length >= 2 ? 0.45 : 0.25) : 0.6);
}

/** Scatter. Its icon is Lucide's "chart-scatter" (ISC License; see ../ICONS-LICENSE.txt). */
export const scatter: VisualizationDefinition = {
  id: "scatter",
  name: "Scatter",
  icon: [
    ["circle", { cx: "7.5", cy: "7.5", r: ".5", fill: "currentColor" }],
    ["circle", { cx: "18.5", cy: "5.5", r: ".5", fill: "currentColor" }],
    ["circle", { cx: "11.5", cy: "11.5", r: ".5", fill: "currentColor" }],
    ["circle", { cx: "7.5", cy: "16.5", r: ".5", fill: "currentColor" }],
    ["circle", { cx: "17.5", cy: "14.5", r: ".5", fill: "currentColor" }],
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
  ],
  group: GROUPS.distributionAndRelation,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.rawOrders(400), "400 orders", {
    x: "quantity",
    y: "total",
    color: "product__category",
  }),
};
