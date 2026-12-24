import { isMeasure, isNamedBy, isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import type { ResultStats } from "../../stats.ts";
import { fit, misfit, onePerPlace, shapeOf } from "../../suitability.ts";

/** Why arrows cannot be drawn of a result whose names repeat. */
export const ONE_ROW_A_NAME =
  "Needs one row for each name: an arrow goes from one number to one other.";

/** Words that name the number before and the number after, in a column's names. */
const BEFORES = new Set(
  "before previous prior last old earlier first start starting opening baseline plan planned target budget forecast expected".split(
    " ",
  ),
);
const AFTERS = new Set(
  "after current this new now later latest end ending closing actual final".split(" "),
);

/** The two numbers the arrows go between by default. */
export interface Ends {
  from: VizColumn;
  to: VizColumn;
  /** What says they go together: their names, that both hold one kind of number, or their order alone. */
  by: "names" | "kind" | "order";
}

/**
 * The numbers named for a before and an after, where the result has one of
 * each; otherwise its first two of one kind (two amounts of money, two
 * counts), else its first two.
 */
export function endsOf(columns: readonly VizColumn[]): Ends | undefined {
  const numbers = columns.filter(isMeasure);
  const from = numbers.find((one) => isNamedBy(one, BEFORES) && !isNamedBy(one, AFTERS));
  const to = numbers.find((one) => isNamedBy(one, AFTERS) && !isNamedBy(one, BEFORES));
  if (from !== undefined && to !== undefined) return { from, to, by: "names" };
  for (const [index, first] of numbers.entries()) {
    const second = numbers
      .slice(index + 1)
      .find((one) => one.semanticType === first.semanticType && one.baseType === first.baseType);
    if (second !== undefined) return { from: first, to: second, by: "kind" };
  }
  const [first, second] = numbers;
  return first === undefined || second === undefined
    ? undefined
    : { from: first, to: second, by: "order" };
}

const SCORES = { names: 0.55, kind: 0.3, order: 0.1 } as const;

/**
 * How well it fits a result: one grouping with a row for each of its
 * values, and two numbers. Best where the numbers are named as a before and
 * an after, and less over time, which a line shows better. Never drawn of
 * itself: two numbers of a row need not measure the same thing.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const ends = endsOf(columns);
  if (ends === undefined) {
    return misfit("Needs two numbers to compare, such as last year's and this year's.");
  }
  const [name, ...others] = shapeOf(columns, stats).dimensions;
  if (name === undefined) return misfit("Needs a grouping: an arrow for each of its values.");
  if (others.length > 0) return misfit("Needs one grouping: an arrow for each of its values.");
  if (!onePerPlace(stats, name)) return misfit(ONE_ROW_A_NAME);
  return fit(isTemporal(name) ? Math.min(0.2, SCORES[ends.by]) : SCORES[ends.by]);
}

/**
 * Before and after: an arrow from one number to another for each name. Its
 * icon is Novi's own (see ../ICONS-LICENSE.txt): two arrows, each from a dot.
 */
export const change: VisualizationDefinition = {
  id: "change",
  name: "Before and after",
  icon: [
    ["circle", { cx: "5", cy: "7", r: "2" }],
    ["path", { d: "M7 7h13" }],
    ["path", { d: "m17 4 3 3-3 3" }],
    ["circle", { cx: "19", cy: "17", r: "2" }],
    ["path", { d: "M17 17H4" }],
    ["path", { d: "m7 14-3 3 3 3" }],
  ],
  group: GROUPS.timeAndComparison,
  skeleton: "bars",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: async () => (await import("./example.ts")).example(),
};
