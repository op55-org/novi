import { isDimension, isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { type ResultStats, statsOf } from "../../stats.ts";
import { fit, misfit } from "../../suitability.ts";

/** Whether a column can name the lanes: a grouping other than a time. */
export const isLane = (column: VizColumn): boolean => isDimension(column) && !isTemporal(column);

/** Words that name when something starts and when it ends, in a column's names. */
const STARTS = words(
  "start starts started starting begin begins began opened open created since from first min",
);
const ENDS = words(
  "end ends ended ending finish finishes finished close closed closes resolved completed done until to last max delivered returned due",
);

function words(list: string): ReadonlySet<string> {
  return new Set(list.split(" "));
}

/** Whether a column's name holds one of some words: "closed_at", "Closed at", "closedAt". */
function named(column: VizColumn, list: ReadonlySet<string>): boolean {
  return [column.name, column.displayName].some((name) =>
    name
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^\p{L}]+/u)
      .some((word) => list.has(word)),
  );
}

/** The two times a timeline draws from and to by default. */
export interface Ends {
  start: VizColumn;
  end: VizColumn;
  /** Whether their names say so, not only their values. */
  named: boolean;
}

/**
 * The times named for a start and for an end, where the result has one of
 * each; otherwise its two earliest times, the earlier one first.
 */
export function endsOf(columns: readonly VizColumn[], stats: ResultStats): Ends | undefined {
  const times = columns.filter(isTemporal);
  const start = times.find((column) => named(column, STARTS) && !named(column, ENDS));
  const end = times.find((column) => named(column, ENDS) && !named(column, STARTS));
  if (start !== undefined && end !== undefined) return { start, end, named: true };
  const least = (column: VizColumn, end: "min" | "max") => {
    const value = statsOf(stats, column.name)[end];
    return typeof value === "number" ? value : Number.POSITIVE_INFINITY;
  };
  const byValue = (a: VizColumn, b: VizColumn) => {
    const [first, second] = [least(a, "min"), least(b, "min")];
    if (first !== second) return first < second ? -1 : 1;
    const [one, other] = [least(a, "max"), least(b, "max")];
    return one === other ? 0 : one < other ? -1 : 1;
  };
  const [from, to] = [...times].sort(byValue);
  return from === undefined || to === undefined ? undefined : { start: from, end: to, named: false };
}

/**
 * How well it fits a result: two times and a grouping for the lanes. Best
 * where the times are named as a start and an end. Never drawn of itself:
 * two times of a row need not be the ends of anything.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const ends = endsOf(columns, stats);
  if (ends === undefined) return misfit("Needs two times: when each row starts and when it ends.");
  if (!columns.some(isLane)) {
    return misfit("Needs a grouping to put the bars in lanes, such as a team or a task.");
  }
  return fit(ends.named ? 0.6 : 0.2);
}

/** Timeline: a bar from a start to an end. Its icon is Lucide's "chart-gantt" (see ../ICONS-LICENSE.txt). */
export const timeline: VisualizationDefinition = {
  id: "timeline",
  name: "Timeline",
  icon: [
    ["path", { d: "M10 6h8" }],
    ["path", { d: "M12 16h6" }],
    ["path", { d: "M3 3v16a2 2 0 0 0 2 2h16" }],
    ["path", { d: "M8 11h7" }],
  ],
  group: GROUPS.timeAndComparison,
  skeleton: "bars",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: async () => (await import("./example.ts")).example(),
};
