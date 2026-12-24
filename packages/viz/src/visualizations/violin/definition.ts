import { isSpreadGroup, needsSpread } from "../../charts/spread.ts";
import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { distinct, fit, misfit } from "../../suitability.ts";

/** Rows a group needs, on average, for the shape of its values to say more than the values do. */
const ROWS_FOR_A_SHAPE = 20;

/**
 * How well it fits a result: under the box plot, which reads as well of a
 * few rows; a shape is drawn of many, so it ranks low where no grouping
 * gives its values enough of them.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const needs = needsSpread(
    columns,
    stats,
    "Needs rows, not a summary: each violin shows the shape of one group's values.",
  );
  if (needs !== undefined) return misfit(needs);
  const shaped = columns.some((column) => {
    const values = isSpreadGroup(column) ? distinct(stats, column) : 0;
    return values > 0 && stats.rowCount / values >= ROWS_FOR_A_SHAPE;
  });
  return fit(shaped ? 0.33 : 0.08);
}

/** Violin. Its icon is drawn for Novi (see ../ICONS-LICENSE.txt). */
export const violin: VisualizationDefinition = {
  id: "violin",
  name: "Violin",
  icon: [
    ["path", { d: "M12 2c-.5 4-5 5-5 10s4.5 6 5 10c.5-4 5-5 5-10s-4.5-6-5-10z" }],
    ["path", { d: "M12 9v6" }],
  ],
  group: GROUPS.distributionAndRelation,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.rawOrders(800), "800 orders"),
};
