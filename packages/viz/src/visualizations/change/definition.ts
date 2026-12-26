import { holdsWord, isDimension, isMeasure, isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { ownValue } from "../../records.ts";
import { type ResultStats, statsOf } from "../../stats.ts";
import {
  comparedBy,
  fit,
  holdsValues,
  misfit,
  NEEDS_NUMBER,
  onePerPlace,
  shapeOf,
} from "../../suitability.ts";

/** Why arrows cannot be drawn of a result whose names repeat. */
export const ONE_ROW_A_NAME =
  "Needs one row for each name: an arrow goes from one number to one other.";
/** Why arrows cannot be drawn where the second grouping has one value, or more than two. */
export const JUST_TWO =
  "Needs a second grouping of just two values to compare, such as two years: filter the results to the two.";

/** Why no arrow can be drawn between two values no name has a number at both of. */
const NO_PAIR =
  "Needs a name with a number at both of the two values compared; none here has both.";

/** Why no arrow can be drawn between two numbers no row holds both of. */
const NO_ROW = "Needs a row that holds both numbers compared; none here has both.";

/** Words that name the number before and the number after, in a column's names or a grouping's values. */
const BEFORES = new Set(
  "before previous prior last old earlier first start starting opening baseline plan planned target budget forecast expected".split(
    " ",
  ),
);
const AFTERS = new Set(
  "after current this new now later latest end ending closing actual final".split(" "),
);

/** Whether a text names a before and not an after, an after and not a before, or neither. */
function saysEnd(texts: readonly string[]): "before" | "after" | undefined {
  const [before, after] = [BEFORES, AFTERS].map((words) =>
    texts.some((text) => holdsWord(text, words)),
  );
  return before === after ? undefined : before ? "before" : "after";
}

/** The two numbers the arrows go between by default. */
export interface Ends {
  from: VizColumn;
  to: VizColumn;
  /** What says they go together: their names, that both hold one kind of number, or their order alone. */
  by: "names" | "kind" | "order";
  /** Whether some row holds both, so an arrow can be drawn; so taken where no rows were read. */
  meet: boolean;
}

/**
 * The numbers named for a before and an after, where the result has one of
 * each; otherwise its first two of one kind (two amounts of money, two
 * counts), else its first two: of those that some row holds together, where
 * any are.
 */
export function endsOf(columns: readonly VizColumn[], stats: ResultStats): Ends | undefined {
  const numbers = columns.filter(isMeasure);
  const named = (end: "before" | "after") =>
    numbers.filter((one) => saysEnd([one.name, one.displayName]) === end);
  const meet = (from: VizColumn, to: VizColumn) =>
    stats.together === undefined ||
    (ownValue(stats.together, from.name)?.includes(to.name) ?? false);
  const after = named("after");
  const all = numbers.flatMap((from, index) =>
    numbers.slice(index + 1).map((to) => ({ from, to })),
  );
  const ranked = [
    ...named("before").flatMap((from) => after.map((to) => ({ from, to, by: "names" as const }))),
    ...all
      .filter(
        ({ from, to }) => from.semanticType === to.semanticType && from.baseType === to.baseType,
      )
      .map((pair) => ({ ...pair, by: "kind" as const })),
    ...all.map((pair) => ({ ...pair, by: "order" as const })),
  ].map((pair) => ({ ...pair, meet: meet(pair.from, pair.to) }));
  return ranked.find((pair) => pair.meet) ?? ranked[0];
}

/** The grouping that names the arrows, and the one whose two values they go between. */
export interface Pair {
  name: VizColumn;
  split: VizColumn;
}

/**
 * How a result of one number and two groupings is compared: between the
 * two values of one, a time's before another's, for each value of the
 * other. Undefined where neither grouping holds just two.
 */
export function pairOf(columns: readonly VizColumn[], stats: ResultStats): Pair | undefined {
  const pairs = columns.filter(isDimension).flatMap((name): Pair[] => {
    const split = comparedBy(columns, stats, name);
    return split === undefined ? [] : [{ name, split }];
  });
  return pairs.find(({ split }) => isPeriod(split, stats)) ?? pairs[0];
}

/** Whether a grouping's two values are periods, or say which is before: times, years, "Plan" and "Actual". */
function isPeriod(split: VizColumn, stats: ResultStats): boolean {
  if (isTemporal(split)) return true;
  const { min, max } = statsOf(stats, split.name);
  const texts = [min, max].map(String);
  if (texts.every((text) => /^(19|20)\d\d$/.test(text))) return true;
  const ends = texts.map((text) => saysEnd([text]));
  return ends.includes("before") && ends.includes("after");
}

/**
 * Two values in the order an arrow goes from one to the other: the one
 * whose text names a before first, or the other's an after; else the
 * earlier or the lesser first, as `given`.
 */
export function inOrder<V>(given: readonly [V, V], textOf: (value: V) => string): [V, V] {
  const [first, second] = given;
  const [one, other] = [saysEnd([textOf(first)]), saysEnd([textOf(second)])];
  const turned = one !== other && (other === "before" || (one === "after" && other === undefined));
  return turned ? [second, first] : [first, second];
}

const SCORES = { names: 0.55, kind: 0.3, order: 0.1 } as const;
/** Over time a line shows two numbers better. */
const OVER_TIME = 0.2;

/**
 * How well it fits a result: a grouping with a row for each of its values
 * and two numbers, or one number and a second grouping of two values. Best
 * where the numbers are named as a before and an after, or the values are
 * periods. Never drawn of itself: two numbers of a row need not measure
 * the same thing, and two values need not be a before and an after.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const { dimensions, measures } = shapeOf(columns, stats);
  const [name, second, ...others] = dimensions;
  if (measures.length === 0) return misfit(NEEDS_NUMBER);
  if (name === undefined) return misfit("Needs a grouping: an arrow for each of its values.");
  if (second !== undefined) {
    if (others.length > 0) {
      return misfit("Needs two groupings at most: one to name the arrows, and one of two values.");
    }
    if (stats.uniqueGroups === false) return misfit(ONE_ROW_A_NAME);
    const pair = pairOf(columns, stats);
    if (pair === undefined) {
      return misfit(dimensions.some((one) => holdsValues(stats, one, 2)) ? NO_PAIR : JUST_TWO);
    }
    const score = isPeriod(pair.split, stats) ? SCORES.names : SCORES.kind;
    return fit(isTemporal(pair.name) ? Math.min(OVER_TIME, score) : score);
  }
  const ends = endsOf(columns, stats);
  if (ends === undefined) {
    return misfit(
      "Needs two numbers to compare, such as last year's and this year's, or a second grouping of two values.",
    );
  }
  if (!onePerPlace(stats, name)) return misfit(ONE_ROW_A_NAME);
  const empty = [ends.from, ends.to].find((end) => statsOf(stats, end.name).missing === 1);
  if (empty !== undefined)
    return misfit("Needs two numbers to compare: one of the two holds none.");
  if (!ends.meet) return misfit(NO_ROW);
  return fit(isTemporal(name) ? Math.min(OVER_TIME, SCORES[ends.by]) : SCORES[ends.by]);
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
