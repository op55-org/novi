import { isAdditive, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { shopExample } from "../../examples.ts";
import type { ResultStats } from "../../stats.ts";
import {
  distinct,
  fit,
  misfit,
  NEEDS_NUMBER,
  ONE_ROW_PER_STEP,
  onePerPlace,
  shapeOf,
  zeroOrMore,
} from "../../suitability.ts";

/**
 * The most steps a funnel has. It is the stages of a process, each read by
 * itself and against the one before it, in a bar of its own that no axis
 * names; the bars share the chart's height, and past this many each is too
 * thin to see or point at.
 */
const MAX_STEPS = 100;

/**
 * How well it fits a result. A funnel compares each step with the first
 * and the one before it, and never adds its steps up, so any measure fits:
 * unique people at each step as well as a count. Herceg adds up the rows
 * of one step, which only a measure that adds up may be.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  const measure = shape.measures.find(isAdditive) ?? shape.measures[0];
  if (!measure) return misfit(NEEDS_NUMBER);
  const steps = shape.names[0];
  if (!steps) return misfit("Needs a grouping of steps, such as the stages of a checkout.");
  if (shape.dimensions.length > 1) return misfit("Needs one grouping: a step per value.");
  if (!isAdditive(measure) && !onePerPlace(stats, steps)) return misfit(ONE_ROW_PER_STEP);
  if (distinct(stats, steps) > MAX_STEPS)
    return misfit(`Needs ${MAX_STEPS} steps at most, each to be seen in a bar of its own.`);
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
