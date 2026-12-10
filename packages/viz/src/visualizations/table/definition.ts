import { FALLBACK, PREFERRED, resultKind } from "../../auto.ts";
import type { VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, shapeOf } from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  // Drawn automatically for rows and what charts read badly, and wherever
  // nothing else asks to be.
  const kind = resultKind(columns, stats);
  const automatic =
    kind === "rows" || kind === "numbers" || kind === "other" ? PREFERRED : FALLBACK;
  if (!shape.summary) return fit(0.9, automatic);
  if (shape.dimensions.length >= 3 || columns.length > 6) return fit(0.6, automatic);
  return fit(0.3, automatic);
}

/** Table. Its icon is Lucide's "table" (ISC License; see ../ICONS-LICENSE.txt). */
export const table: VisualizationDefinition = {
  id: "table",
  name: "Table",
  icon: [
    ["path", { d: "M12 3v18" }],
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
    ["path", { d: "M3 9h18" }],
    ["path", { d: "M3 15h18" }],
  ],
  group: GROUPS.tables,
  skeleton: "rows",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.rawOrders(40), "Orders, as rows"),
};
