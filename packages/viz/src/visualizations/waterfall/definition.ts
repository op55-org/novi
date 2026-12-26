import { isAdditive, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import type { ResultStats } from "../../stats.ts";
import {
  atMostCounted,
  fit,
  misfit,
  NEEDS_ADDITIVE,
  NEEDS_NUMBER,
  onePerPlace,
  shapeOf,
} from "../../suitability.ts";

/** Why a waterfall cannot draw a result whose steps repeat. */
export const ONE_ROW_A_STEP =
  "Needs one row for each step: a step of two rows has no one amount to carry.";

/**
 * How well it fits a result: one grouping of steps and one number that
 * adds up, each step on a row of its own. A running total adds the steps
 * up, so only a number that adds up fits. Never drawn of itself: a person
 * picks it.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const amount = shape.measures.find(isAdditive);
  if (amount === undefined) return misfit(NEEDS_ADDITIVE);
  const [steps, ...others] = shape.dimensions;
  if (steps === undefined)
    return misfit("Needs a grouping of steps, such as a month or a category.");
  if (others.length > 0) return misfit("Needs one grouping: a step for each value.");
  if (!onePerPlace(stats, steps))
    return misfit(stats.uniqueGroups ? atMostCounted("steps") : ONE_ROW_A_STEP);
  return fit(shape.rows <= 24 ? 0.3 : 0.1);
}

/** Waterfall: a running total, step by step. */
export const waterfall: VisualizationDefinition = {
  id: "waterfall",
  name: "Waterfall",
  icon: [
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["path", { d: "M7 17v-7" }],
    ["path", { d: "M11 10V6" }],
    ["path", { d: "M15 6v6" }],
    ["path", { d: "M19 17v-5" }],
  ],
  group: GROUPS.timeAndComparison,
  skeleton: "bars",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: async () => (await import("./example.ts")).example(),
};
