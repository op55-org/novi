import type { VizColumn } from "../../columns.ts";
import { isAdditive } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import {
  fit,
  misfit,
  NEEDS_ADDITIVE,
  NEEDS_NUMBER,
  shapeOf,
  zeroOrMore,
} from "../../suitability.ts";

/** How well it fits a result. */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  // Each step is written as a share of the first: the measure adds up.
  const measure = shape.measures.find(isAdditive);
  if (!measure) return misfit(NEEDS_ADDITIVE);
  if (!shape.names[0])
    return misfit("Needs a grouping of steps, such as the stages of a checkout.");
  if (shape.dimensions.length > 1) return misfit("Needs one grouping: a step per value.");
  if (!zeroOrMore(stats, measure)) return misfit("Needs numbers that are zero or more.");
  return fit(shape.rows <= 8 ? 0.35 : 0.1);
}

/** Funnel. Its icon is Lucide's "funnel" (ISC License; see ../ICONS-LICENSE.txt). */
export const funnel: VisualizationDefinition = {
  id: "funnel",
  name: "Funnel",
  icon: [
    [
      "path",
      {
        d: "M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z",
      },
    ],
  ],
  group: GROUPS.partOfWhole,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: shopExample((shop) => shop.checkoutFunnel(), "Checkout"),
};
