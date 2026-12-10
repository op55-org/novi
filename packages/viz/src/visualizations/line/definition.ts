import { preferring } from "../../auto.ts";
import {
  GROUPS,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import { lineFit } from "../../suitability.ts";

/** Line. Its icon is Lucide's "chart-line" (ISC License; see ../ICONS-LICENSE.txt). */
export const line: VisualizationDefinition = {
  id: "line",
  name: "Line",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["path", { d: "m19 9-5 5-4-4-3 3" }],
  ],
  group: GROUPS.timeAndComparison,
  // Drawn automatically for a time grouping, or a grouping of many numbers.
  suitability: (columns, stats) =>
    preferring(lineFit(columns, stats), ["periods", "many-numbers"], columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByMonthAndCategory(), "Revenue by month and category"),
};
