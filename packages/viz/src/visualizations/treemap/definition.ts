import {
  GROUPS,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import { treemapFit } from "../../suitability.ts";

/** Treemap. Its icon is Lucide's "layout-dashboard" (ISC License; see ../ICONS-LICENSE.txt). */
export const treemap: VisualizationDefinition = {
  id: "treemap",
  name: "Treemap",
  icon: [
    ["rect", { width: "7", height: "9", x: "3", y: "3", rx: "1" }],
    ["rect", { width: "7", height: "5", x: "14", y: "3", rx: "1" }],
    ["rect", { width: "7", height: "9", x: "14", y: "12", rx: "1" }],
    ["rect", { width: "7", height: "5", x: "3", y: "16", rx: "1" }],
  ],
  group: GROUPS.partOfWhole,
  skeleton: "block",
  suitability: (columns, stats) => treemapFit(columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByProduct(), "Revenue by product"),
};
