import { type ChartConfig, colorbar, estimateText } from "herceg";
import type { VizContext } from "../contracts.ts";
import type { PanelControl } from "../panel.ts";
import type { SettingsReader } from "../settings.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import type { HercegTable } from "../table.ts";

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

/** CSS pixels of the key Herceg draws of a ramp in one line: the ramp, what is around its words, and the drawing's padding. */
const RAMP_LENGTH = 120;
const RAMP_GAPS = 22;
const RAMP_PADDING = 16;
const RAMP_FONT = "12px sans-serif";
const RAMP_THICKNESS = 10;
/** CSS pixels a ramp is long at least, and its two ends apart. */
const LEAST_RAMP = 40;
const RAMP_CLEAR = 8;
/** CSS pixels a drawing is high at least to give a ramp's name a line of its own. */
const TITLED_HEIGHT = 220;

/** CSS pixels a key that writes its values under its ramp takes past one in a line. */
export const RAMP_BELOW = 18;

/**
 * The key of a ramp where the line Herceg draws it in, "Revenue 4,120
 * [ramp] 412,300", is wider than the drawing, which would cut its highest
 * value off: the ramp with its two ends written under it, and the
 * measure's name over it where that has room. Nothing where the line fits.
 * `cells` are the values of the cells, those with none NaN: a column of
 * their table, or `cellSums` where the cells sum its rows.
 */
export function rampKey(
  context: Pick<VizContext, "width" | "height">,
  cells: Iterable<number>,
  measure: { title: string; write: (value: number) => string },
): Pick<ChartConfig, "guides"> {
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
  if (title + low + high + RAMP_LENGTH + RAMP_GAPS <= wide) return {};
  // The ends stand under the ramp's, half of each past it, clear of each other.
  const past = (low + high) / 2;
  const length = Math.min(wide - past, Math.max(RAMP_LENGTH, past + RAMP_CLEAR));
  return {
    guides: [
      colorbar({
        place: { side: "top" },
        length: Math.max(LEAST_RAMP, length),
        thickness: RAMP_THICKNESS,
        ticks: { values: lowest === highest ? [lowest] : [lowest, highest] },
        labels: { overlap: "hide" },
        ...(title <= wide && context.height >= TITLED_HEIGHT ? { title: measure.title } : {}),
      }),
    ],
  };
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
