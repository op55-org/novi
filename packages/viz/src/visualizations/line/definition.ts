import {
  GROUPS,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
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
  suitability: (columns, stats) => lineFit(columns, stats),
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
};
