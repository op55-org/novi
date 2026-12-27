import { axis, type ChartConfig, estimateText } from "herceg";
import type { VizContext } from "../contracts.ts";
import { type LegendOption, legendDepth, legendWidth } from "./common.ts";

/** CSS pixels around a plot: the drawing's padding, the axis under it, that axis' title, and a legend's gap. */
const PADDING = 16;
const AXIS = 20;
const TITLE = 20;
const LEGEND_GAP = 8;

/** The font an axis writes its names in, for `estimateText`. */
export const NAME_FONT = "12px sans-serif";
/** CSS pixels a name takes down an axis, clear of the next. */
export const NAME_HEIGHT = 13;

/** The share of a drawing's width Herceg gives the names beside a plot at most. */
const NAMES_SHARE = 0.3;
/** The share a name is shortened to, so one a page's font writes a little wider is not cut. */
const NAME_SHARE = 0.28;

/**
 * A name as it is written beside a plot in a drawing `width` wide:
 * shortened with an ellipsis where it is longer than its room. Herceg
 * shortens the names of an axis of its own, and not those of one a chart
 * lists to have every name written.
 */
export function besidePlot(name: string, width: number): string {
  const room = width * NAME_SHARE;
  if (estimateText(name, NAME_FONT) <= room) return name;
  const characters = [...name];
  const cut = (count: number) => `${characters.slice(0, count).join("").trimEnd()}…`;
  let [fits, past] = [0, characters.length];
  while (past - fits > 1) {
    const middle = Math.floor((fits + past) / 2);
    if (estimateText(cut(middle), NAME_FONT) <= room) fits = middle;
    else past = middle;
  }
  return cut(fits);
}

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

/** CSS pixels Herceg spaces the names of an axis of its own by: a line of them, and 6 more. */
const HERCEG_SPACING = 21;

const widest = (names: readonly string[]): number =>
  names.reduce((most, name) => Math.max(most, estimateText(name, NAME_FONT)), 0);

/** How many lines apart Herceg's own axis writes names, of lines `step` pixels apart. */
const namesApart = (step: number): number => Math.max(1, Math.ceil(HERCEG_SPACING / step));

/**
 * The room a listed axis needs past what Herceg keeps for it, which is
 * that of the names its own axis would write: what the widest of the
 * others is wider, up to `most`.
 */
function roomForAll(
  names: readonly string[],
  height: number,
  most = Number.POSITIVE_INFINITY,
): Pick<ChartConfig, "padding"> {
  const every = namesApart(height / Math.max(1, names.length));
  const written = names.filter((_, index) => index % every === 0);
  const wider = Math.min(widest(names), most) - Math.min(widest(written), most);
  return wider > 0 ? { padding: { left: PADDING / 2 + Math.ceil(wider) } } : {};
}

/**
 * What a chart whose lines run down its side takes to write a name at
 * every line, in a plot `height` tall: `names`, each line's in order,
 * shortened already (`besidePlot`), blank for a line of none. Herceg's own
 * axis leaves out every other name, or more, where lines are closer than
 * 21 px; one a chart lists writes them all.
 */
export function namedLines(
  names: readonly string[],
  height: number,
): Pick<ChartConfig, "guides" | "padding"> {
  return {
    guides: [axis({ scale: "y", labels: { overlap: "show", duplicates: "show" } })],
    ...roomForAll(names, height),
  };
}

/**
 * `namedLines` for names a chart cannot shorten, being its field's values:
 * one longer than its room would lose its beginning at the drawing's edge.
 * Nothing where more would than Herceg's own axis leaves out, which
 * shortens those it writes; so never one where lines are apart enough for
 * it to name them all.
 */
export function namedByField(
  names: readonly string[],
  { width }: Pick<VizContext, "width">,
  height: number,
): Pick<ChartConfig, "guides" | "padding"> {
  const most = width * NAMES_SHARE;
  const cut = names.filter((name) => estimateText(name, NAME_FONT) > most).length;
  const every = namesApart(height / Math.max(1, names.length));
  const leftOut = names.length - Math.ceil(names.length / every);
  if (cut > leftOut) return {};
  return {
    guides: [axis({ scale: "y", labels: { overlap: "show" } })],
    ...roomForAll(names, height, most),
  };
}
