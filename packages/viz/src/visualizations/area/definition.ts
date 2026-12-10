import {
  GROUPS,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import { lineFit } from "../../suitability.ts";

/** Area. Its icon is Lucide's "chart-area" (ISC License; see ../ICONS-LICENSE.txt). */
export const area: VisualizationDefinition = {
  id: "area",
  name: "Area",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    [
      "path",
      {
        d: "M7 11.207a.5.5 0 0 1 .146-.353l2-2a.5.5 0 0 1 .708 0l3.292 3.292a.5.5 0 0 0 .708 0l4.292-4.292a.5.5 0 0 1 .854.353V16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1z",
      },
    ],
  ],
  group: GROUPS.timeAndComparison,
  suitability: (columns, stats) => lineFit(columns, stats, true),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.revenueByMonthAndCategory(), "Revenue by month and category"),
};
