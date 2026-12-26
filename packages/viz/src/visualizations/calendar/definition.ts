import { isAdditive, isDimension, isTemporal, type VizColumn } from "../../columns.ts";
import {
  GROUPS,
  type Suitability,
  type VisualizationDefinition,
  type VisualizationImplementation,
} from "../../contracts.ts";
import { noCoarser } from "../../panel.ts";
import type { ResultStats } from "../../stats.ts";
import { distinct, fit, misfit, NEEDS_NUMBER, onePerPlace, shapeOf } from "../../suitability.ts";

/** Whether a column's times each stand on one day: dates, days, and finer or single times. */
export const isDay = (column: VizColumn): boolean =>
  isTemporal(column) && noCoarser(column.unit, "day");

/** Whether a column's values are days themselves, not times within them. */
export const isWholeDay = (column: VizColumn): boolean =>
  column.unit === "day" || (column.unit === undefined && column.baseType === "date");

/** The time a calendar's days are read from by default: a grouping first. */
export function dayColumn(columns: readonly VizColumn[]): VizColumn | undefined {
  return columns.find((column) => isDimension(column) && isDay(column)) ?? columns.find(isDay);
}

/** Whether each row has a day of its own, so its number need not add up. */
export const oneRowADay = (stats: ResultStats, date: VizColumn): boolean =>
  isWholeDay(date) && onePerPlace(stats, date);

/** Fewer days than this read better as a line or bars. */
const TWO_WEEKS = 14;

/**
 * How well it fits a result: a number and a time that stands on a day.
 * Best for one number a day over weeks. Never drawn of itself: a line
 * draws the same days as a trend, and a person picks the calendar.
 */
function fits(columns: readonly VizColumn[], stats: ResultStats): Suitability {
  const shape = shapeOf(columns, stats);
  if (shape.measures.length === 0) return misfit(NEEDS_NUMBER);
  const date = dayColumn(columns);
  if (date === undefined) {
    return misfit("Needs a date, or a time grouped by the day, the hour, or the minute.");
  }
  if (!shape.measures.some(isAdditive) && !oneRowADay(stats, date)) {
    return misfit(
      "Needs one row for each day: its number does not add up, so rows of one day cannot be combined.",
    );
  }
  if (!isWholeDay(date) || shape.dimensions.length > 1) return fit(0.2);
  return fit(distinct(stats, date) >= TWO_WEEKS ? 0.6 : 0.3);
}

/** Calendar: a number for each day. Its icon is Lucide's "calendar-days" (see ../ICONS-LICENSE.txt). */
export const calendar: VisualizationDefinition = {
  id: "calendar",
  name: "Calendar",
  icon: [
    ["path", { d: "M8 2v3" }],
    ["path", { d: "M16 2v3" }],
    ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
    ["path", { d: "M3 9h18" }],
    ["path", { d: "M8 13h.01" }],
    ["path", { d: "M12 13h.01" }],
    ["path", { d: "M16 13h.01" }],
    ["path", { d: "M8 17h.01" }],
    ["path", { d: "M12 17h.01" }],
    ["path", { d: "M16 17h.01" }],
  ],
  group: GROUPS.timeAndComparison,
  skeleton: "block",
  suitability: fits,
  load: async () =>
    (await import("./implementation.ts")).implementation as VisualizationImplementation,
  example: async () => (await import("./example.ts")).example(),
};
