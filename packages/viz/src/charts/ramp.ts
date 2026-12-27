import { type ChartConfig, estimateText } from "herceg";
import type { VizContext } from "../contracts.ts";
import type { IssueList } from "../issues.ts";
import type { PanelControl } from "../panel.ts";
import type { SettingsReader } from "../settings.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import type { HercegTable } from "../table.ts";
import { isSmall } from "./common.ts";

/**
 * How a measure's values are placed along a color ramp, for charts that
 * color cells by a number: evenly, or by their logarithm, for values
 * spanning several orders.
 */
export type RampScale = "linear" | "log";

/** The setting that chooses it, stored under `colorScale`. */
export const rampControl = (): PanelControl => ({
  kind: "choice",
  key: "colorScale",
  label: "Color scale",
  options: [
    { value: "linear", label: "Linear" },
    { value: "log", label: "Logarithmic" },
  ],
});

/**
 * The ramp of a measure's values. Never logarithmic unless chosen, and only
 * where every value is above zero: a cell's value is a row's or a sum of
 * rows', above zero where every row's is. A choice not used is said.
 */
export function readRamp(
  reader: SettingsReader,
  stats: ResultStats,
  measure: string | null,
): RampScale {
  const chosen = reader.choice("colorScale", ["linear", "log"] as const, "linear");
  if (chosen === "linear") return chosen;
  const lowest = measure === null ? undefined : statsOf(stats, measure).min;
  if (typeof lowest === "number" && lowest > 0) return chosen;
  reader.issues.push({
    key: "colorScale",
    message: "Logarithmic colors need values above zero; the colors are linear.",
  });
  return "linear";
}

/**
 * CSS pixels across of the key Herceg draws of a ramp ("Legends" in its
 * guide): the ramp where it is shortest, what is around its words, and the
 * drawing's padding.
 */
const RAMP_SHORTEST = 60;
const RAMP_GAPS = 22;
const RAMP_PADDING = 16;
const RAMP_FONT = "12px sans-serif";
/** CSS pixels the two ends under a ramp are apart at least. */
const RAMP_CLEAR = 8;

/** CSS pixels a key takes over what it is the key of, on one line, and for each line more. */
const RAMP_LINE = 28;
const RAMP_LINE_MORE = 18;
/** CSS pixels an axis' names and the drawing's padding take under that, and what is left for it at least. */
const RAMP_UNDER = 33;
const LEAST_KEYED = 30;

/** CSS pixels a measure's name takes in a key past its first line. */
const titleMore = (title: string): number => (title.split("\n").length - 1) * RAMP_LINE_MORE;

/**
 * CSS pixels the key of a ramp takes over what it is the key of at most,
 * for a chart that must know what is left before it knows the values: the
 * lines there is room for on a small card, whose key may take three, and
 * nothing on one too low for any key (`rampKey`).
 */
export function rampRoom(context: Pick<VizContext, "width" | "height">, title: string): number {
  const named = titleMore(title);
  const spare = context.height - RAMP_UNDER - LEAST_KEYED - named;
  if (spare < RAMP_LINE) return 0;
  const more = isSmall(context) ? Math.floor((spare - RAMP_LINE) / RAMP_LINE_MORE) : 0;
  return RAMP_LINE + named + RAMP_LINE_MORE * Math.min(2, more);
}

/**
 * Whether the key of a ramp is left out, which Herceg draws on one line,
 * "Revenue 4,120 [ramp] 412,300", or where that is wider than the drawing
 * with the measure's name over the rest, then the two ends under the ramp.
 * A drawing too narrow for both ends, or too low to keep room for what the
 * key is of, has none, and says so of its `rows`. `cells` are the values
 * of the cells, those with none NaN: a column of their table, or
 * `cellSums` where the cells sum its rows.
 */
export function rampKey(
  context: Pick<VizContext, "width" | "height">,
  cells: Iterable<number>,
  measure: { name: string; title: string; write: (value: number) => string },
  issues: IssueList,
  rows: number,
): Pick<ChartConfig, "legend"> {
  let lowest = Number.POSITIVE_INFINITY;
  let highest = Number.NEGATIVE_INFINITY;
  for (const value of cells) {
    if (!Number.isFinite(value)) continue;
    lowest = Math.min(lowest, value);
    highest = Math.max(highest, value);
  }
  if (lowest > highest) return {};
  const [low, high] = [lowest, highest].map((value) =>
    estimateText(measure.write(value), RAMP_FONT),
  ) as [number, number];
  const title = estimateText(measure.title, RAMP_FONT);
  const wide = context.width - RAMP_PADDING;
  const ramp = low + high + RAMP_SHORTEST + RAMP_GAPS;
  const lines = title + ramp <= wide ? 1 : ramp <= wide ? 2 : 3;
  const key = RAMP_LINE + (lines - 1) * RAMP_LINE_MORE + titleMore(measure.title);
  const left = context.height - RAMP_UNDER - key;
  if (left >= LEAST_KEYED && low + high + RAMP_CLEAR <= wide) return {};
  issues.add("color-key", measure.name, rows);
  return { legend: false };
}

/**
 * The values of cells that Herceg sums from the rows sharing both their
 * groupings (`reduce: "sum"`), for their key: added in the rows' order, as
 * it adds them, so the ends are the very values it colors by.
 */
export function cellSums(
  data: HercegTable,
  [across, down]: readonly [string, string],
  measure: string,
): Iterable<number> {
  const values = data.numbers(measure);
  const columns = new Map<unknown, Map<unknown, number>>();
  for (let row = 0; row < data.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (!Number.isFinite(value)) continue;
    const column = data.value(across, row);
    const cells = columns.get(column) ?? new Map<unknown, number>();
    columns.set(column, cells);
    const cell = data.value(down, row);
    cells.set(cell, (cells.get(cell) ?? 0) + value);
  }
  return [...columns.values()].flatMap((cells) => [...cells.values()]);
}
