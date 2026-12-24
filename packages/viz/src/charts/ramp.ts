import type { PanelControl } from "../panel.ts";
import type { SettingsReader } from "../settings.ts";
import { type ResultStats, statsOf } from "../stats.ts";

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
