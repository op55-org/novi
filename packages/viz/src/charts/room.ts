import { estimateText } from "herceg";
import type { VizContext } from "../contracts.ts";
import { type LegendOption, legendDepth, legendWidth } from "./common.ts";

/** CSS pixels around a plot: the drawing's padding, the axis under it, that axis' title, and a legend's gap. */
const PADDING = 16;
const AXIS = 20;
const TITLE = 20;
const LEGEND_GAP = 8;

/** The font an axis writes its names in, for `estimateText`. */
export const NAME_FONT = "12px sans-serif";
/** CSS pixels a name takes down an axis, clear of the next: Herceg names each line as tall. */
export const NAME_HEIGHT = 14;
/** The share of a line Herceg leaves between two of an axis' lines, and before the first and after the last. */
export const BAND_GAP = 0.2;

/** The share of a drawing's width Herceg gives the names beside a plot at most. */
const NAMES_SHARE = 0.3;

/** What stands around a plot of named lines beside their names. */
export interface Around {
  /** The axis' title under it, where it has one (`axisTitle`). */
  title?: string;
  /** The legend, and the names of the series in it. */
  legend?: { option: LegendOption; names: readonly string[] };
}

/**
 * The room a plot of named lines has, estimated before Herceg lays the
 * drawing out, for a chart that must know how many lines fit: beside the
 * lines' names, which take three tenths of the width at most, and a legend;
 * above the axis, and its title.
 */
export function plotRoom(
  context: Pick<VizContext, "width" | "height" | "touch">,
  lines: readonly string[],
  { title, legend }: Around = {},
): { width: number; height: number } {
  const { width, height } = context;
  const longest = widest(lines);
  const { option = false, names = [] } = legend ?? {};
  const beside = option !== false && option.place.side === "right" ? legendWidth(names) : 0;
  const above =
    option !== false && option.place.side !== "right"
      ? legendDepth(names, context) + LEGEND_GAP
      : 0;
  const under = AXIS + (title === undefined ? 0 : TITLE);
  return {
    width: Math.max(1, width - PADDING - Math.min(longest + 8, width * NAMES_SHARE) - beside),
    height: Math.max(1, height - PADDING - under - above),
  };
}

/**
 * How many lines a plot `height` tall by `plotRoom` holds, each tall enough
 * to be named: the drawing's own plot may be a pixel less.
 */
export const linesNamed = (height: number): number =>
  Math.max(1, Math.floor((height - 1) / NAME_HEIGHT - BAND_GAP));

const widest = (names: readonly string[]): number =>
  names.reduce((most, name) => Math.max(most, estimateText(name, NAME_FONT)), 0);
