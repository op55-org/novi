import { isDimension, isNumber, isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, priceColumns } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], _stats: ResultStats): Suitability {
  const prices = columns.filter((column) => isNumber(column) && !isDimension(column));
  if (!columns.some(isTemporal)) {
    return misfit(
      prices.length < 4
        ? "Needs a time grouping and an open, high, low, and close."
        : "Needs a time grouping.",
    );
  }
  if (prices.length < 4) return misfit("Needs four numbers: an open, a high, a low, and a close.");
  return fit(priceColumns(columns) ? 0.85 : 0.1);
}

/** Candlestick. Its icon is Lucide's "chart-candlestick" (ISC License; see ../ICONS-LICENSE.txt). */
export const candlestick: VisualizationDefinition = {
  id: "candlestick",
  name: "Candlestick",
  icon: [
    ["path", { d: "M9 5v4" }],
    ["rect", { width: "4", height: "6", x: "7", y: "9", rx: "1" }],
    ["path", { d: "M9 15v2" }],
    ["path", { d: "M17 3v2" }],
    ["rect", { width: "4", height: "8", x: "15", y: "5", rx: "1" }],
    ["path", { d: "M17 13v3" }],
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
  ],
  group: GROUPS.flowAndOther,
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.weeklyExchangeRate(), "Euro to dollar, by week"),
};
