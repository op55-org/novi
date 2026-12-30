import {
  type AxisGuideOptions,
  type AxisOptions,
  axis,
  type ChartConfig,
  type ChartMark,
  estimateText,
} from "herceg";
import type { FieldRule } from "herceg/fields";
import { columnNamed } from "../columns.ts";
import type { BuildInput, ChartDrawing, Drawing } from "../contracts.ts";
import { valueWriter } from "../fields.ts";
import type { HercegTable } from "../table.ts";
import { categoryValues, legendDepth, legendWidth, valueNames } from "./common.ts";
import { NAME_FONT, NAME_HEIGHT } from "./room.ts";

/**
 * How every chart writes the names along an axis of categories, asked once
 * for all of them (`drawWith`): a chart only says what its marks place
 * there. Axes of times and numbers are left as they are.
 */

/** The size names are written at, and the pixels a line of a wrapped one takes. */
const NAME_SIZE = 12;
const LINE = 15;
/** The most lines Herceg breaks a name into. */
const LINES = 3;
/** Pixels between an axis' line and its names, and between two names side by side. */
const GAP = 8;
const CLEAR = 4;
/** The drawing's own padding, both sides together; an axis' title; a key above the plot. */
const PADDING = 16;
const TITLE = 20;
const KEY = 45;
/** The least room worth cutting a name to, a few letters and the ellipsis; and one that tells names apart. */
const LEAST_CUT = 28;
const WELL_CUT = 64;
/** More names than are tried one spacing after another, which takes a tenth of a second for a thousand. */
const MANY = 200;
/** The widest a value axis' ticks are taken to be, and the share of the width names beside a plot take. */
const WIDEST_TICK = 64;
const NAMES_BESIDE = 0.3;
/** What a page's own font may write wider than `estimateText` says. */
const SLACK = 1.04;

/**
 * The share of a drawing's height names take at most under the plot; the
 * share they take where names would otherwise be left out; and the least
 * the plot keeps.
 */
const NAMES_SHARE = 1 / 3;
const NAMES_MOST = 0.45;
const PLOT_SHARE = 0.4;

/**
 * A chart's drawing with every name written along its axes of categories,
 * where there is room for a line each:
 *
 * - under the plot, flat, else on up to three lines, else slanted, else
 *   upright, in about a third of the height;
 * - beside it, one above the other, shortened by Herceg to three tenths of
 *   the width.
 *
 * Where bands are thinner than a line, every second name is written, or
 * every third, and so on. Under the plot Herceg shortens only names it
 * breaks into lines, so names that fit neither way are thinned too.
 */
export function nameCategories(drawing: Drawing, input: BuildInput<unknown>): Drawing {
  if (drawing.kind !== "chart") return drawing;
  const { options } = drawing;
  const guides: NonNullable<ChartConfig["guides"]>[number][] = [];
  if (options.y?.show !== false && bandsAlong(drawing, "y") !== undefined) {
    guides.push(
      axis({ scale: "y", labels: { overlap: "hide", duplicates: "show" }, style: TIGHT }),
    );
  }
  const names = options.x?.show === false ? undefined : bandsAlong(drawing, "x");
  if (names !== undefined) guides.push(axis({ scale: "x", ...under(names, drawing, input) }));
  if (guides.length === 0) return drawing;
  return { ...drawing, options: { ...options, guides: [...(options.guides ?? []), ...guides] } };
}

/** Lines of names one above the other, as close as they can be read. */
const TIGHT = { tickLabel: { lineHeight: NAME_HEIGHT / NAME_SIZE } };

/** What a mark placed by its table's fields was handed; undefined for a rule, or a text at fixed places. */
function placed(
  mark: ChartMark,
): { table: HercegTable; spec: Record<string, unknown> } | undefined {
  if (!("table" in mark) || mark.table === undefined) return undefined;
  const { spec, table } = mark as unknown as { spec: Record<string, unknown>; table: HercegTable };
  return { table, spec };
}

/** The names of the bands along an axis, as written there; undefined for one of times or numbers. */
function bandsAlong({ options }: ChartDrawing, along: "x" | "y"): string[] | undefined {
  const names = new Map<string, string>();
  let found = false;
  for (const mark of options.marks) {
    const { spec, table } = placed(mark) ?? {};
    const field = spec?.[along];
    if (table === undefined || typeof field !== "string") continue;
    if (table.kind(field) !== "category") continue;
    found = true;
    const nameOf = valueNames((options.fields ?? []) as readonly FieldRule[], field);
    for (const value of categoryValues(table, field)) {
      if (!names.has(value)) names.set(value, nameOf(value));
    }
  }
  return found ? [...names.values()] : undefined;
}

/**
 * How the names under a plot are laid out: whole, broken into lines or
 * turned as little as keeps them apart; else cut short on their lines,
 * where those hold enough of them to be told apart; else turned in a deeper
 * room; and left out where nothing holds them all.
 */
function under(
  names: readonly string[],
  drawing: ChartDrawing,
  input: BuildInput<unknown>,
): Pick<AxisGuideOptions, "labels" | "room" | "style"> {
  const step = plotWidth(drawing, input) / Math.max(1, names.length);
  const depth = depthFor(drawing, input, NAMES_SHARE);
  const deeper = depthFor(drawing, input, NAMES_MOST);
  const needed = turnedDepth(names, step);
  const room = step - CLEAR;
  const whole = wholeLines(names, room, depth);
  if (whole !== undefined) return broken(whole);
  if (needed <= depth) return turned(depth);
  const cut = room >= LEAST_CUT ? cutLines(names, room, depth) : undefined;
  if (cut !== undefined && room >= WELL_CUT) return broken(cut);
  if (needed <= deeper) return turned(deeper);
  if (cut !== undefined) return broken(cut);
  // Whole and flat, as many as stand clear; none past the drawing's edge. Of very many, Herceg's own
  // axis finds those in one pass, by the widest.
  return names.length > MANY ? { labels: { ends: "hide" } } : turned(depth, "hide");
}

const broken = (lines: number): Pick<AxisGuideOptions, "labels" | "room"> => ({
  labels: { overlap: "wrap", duplicates: "show" },
  room: { max: GAP + lines * LINE + 1 },
});

const turned = (
  depth: number,
  ends: "room" | "hide" = "room",
): Pick<AxisGuideOptions, "labels" | "room" | "style"> => ({
  labels: { overlap: "hide", duplicates: "show", ends, rotation: { candidates: [0, -45, -90] } },
  room: { max: depth },
  style: TIGHT,
});

/** How deep names `step` pixels apart are turned: slanted where that keeps their lines apart, else upright. */
function turnedDepth(names: readonly string[], step: number): number {
  const longest = names.reduce((long, name) => Math.max(long, widthOf(name)), 0);
  const slanted = step * Math.SQRT1_2 >= NAME_HEIGHT;
  return GAP + (slanted ? (longest + NAME_HEIGHT) * Math.SQRT1_2 : longest);
}

/** What Herceg makes of a name in lines at most `room` wide. */
function linesOf(name: string, room: number): string[] {
  if (widthOf(name) <= room) return [name];
  const lines: string[] = [];
  for (const word of name.split(" ")) {
    const last = lines.at(-1);
    const both = `${last} ${word}`;
    if (last !== undefined && (lines.length >= LINES || widthOf(both) <= room)) {
      lines[lines.length - 1] = both;
    } else lines.push(word);
  }
  return lines;
}

const fit = (lines: readonly string[], room: number) =>
  lines.every((line) => widthOf(line) <= room);
const linesIn = (depth: number) => Math.min(LINES, Math.floor((depth - GAP) / LINE));

/** How many lines hold every name whole, in `depth` pixels; undefined where none do. */
function wholeLines(names: readonly string[], room: number, depth: number): number | undefined {
  let deepest = 1;
  for (const name of names) {
    const lines = linesOf(name, room);
    deepest = Math.max(deepest, lines.length);
    if (deepest > linesIn(depth) || !fit(lines, room)) return undefined;
  }
  return deepest;
}

/**
 * The most lines on which every name is clear of the next once Herceg cuts
 * the last of a longer one short. It cuts no other line: undefined where a
 * word that would stand whole is wider than its room.
 */
function cutLines(names: readonly string[], room: number, depth: number): number | undefined {
  const all = names.map((name) => linesOf(name, room));
  for (let count = linesIn(depth); count >= 1; count--) {
    if (all.every((lines) => fit(lines.length > count ? lines.slice(0, count - 1) : lines, room)))
      return count;
  }
  return undefined;
}

const widthOf = (text: string): number => estimateText(text, NAME_FONT) * SLACK;

/** How deep the names under a plot may be: a share of the height, and no more than leaves the plot its own. */
function depthFor(
  { options, series }: ChartDrawing,
  { context }: BuildInput<unknown>,
  share: number,
): number {
  const { height } = context;
  const { legend, title, guides } = options;
  const side = sideOf(legend);
  const names = series.map(({ label }) => label);
  const titles = [title, options.x?.title].filter(
    (text) => typeof text === "string" && text !== "",
  );
  const around =
    PADDING +
    titles.length * TITLE +
    (side === "top" || side === "bottom" ? legendDepth(names, context) + GAP : 0) +
    (guides?.length ? KEY : 0);
  const left = height * (1 - PLOT_SHARE) - around;
  return Math.max(GAP + LINE, Math.min(height * share, left));
}

const sideOf = (legend: ChartConfig["legend"]): string | undefined =>
  legend && typeof legend === "object" && legend.place && "side" in legend.place
    ? legend.place.side
    : undefined;

/** How wide a plot is, estimated before Herceg lays the drawing out: beside its value axes and a legend. */
function plotWidth(drawing: ChartDrawing, input: BuildInput<unknown>): number {
  const { options, series } = drawing;
  const { width } = input.context;
  const beside =
    sideOf(options.legend) === "right" ? legendWidth(series.map(({ label }) => label)) : 0;
  const axes = new Map<string, number>();
  for (const mark of options.marks) {
    const { spec, table } = placed(mark) ?? {};
    if (spec === undefined || table === undefined) continue;
    const name = typeof spec.axis === "string" ? spec.axis : "left";
    const own = axisOf(options, name);
    if (own?.show === false) continue;
    const titled = typeof own?.title === "string" ? own.title !== "" : name !== "left";
    const fields = (Array.isArray(spec.y) ? spec.y : [spec.y]).filter(
      (field): field is string => typeof field === "string",
    );
    for (const field of fields) {
      const taken = ticksWidth(field, table, own, input) + GAP + (titled ? TITLE : 0);
      axes.set(name, Math.max(axes.get(name) ?? 0, taken));
    }
  }
  const taken = [...axes.values()].reduce((sum, each) => sum + each, 0);
  return Math.max(1, width - PADDING - beside - taken);
}

const axisOf = (options: ChartConfig, name: string): AxisOptions | undefined =>
  name === "left"
    ? options.y
    : name === "right"
      ? options.yRight
      : options.yAxes?.find((each) => each.name === name);

/** About how wide what an axis writes beside the plot is: names, or its ends as its ticks write them. */
function ticksWidth(
  field: string,
  table: HercegTable,
  own: AxisOptions | undefined,
  { fields, result, context }: BuildInput<unknown>,
): number {
  if (table.kind(field) === "category") return context.width * NAMES_BESIDE;
  const column = columnNamed(result.columns, field);
  const ends = table.extent(field);
  if (column === undefined || !ends) return WIDEST_TICK;
  const { format } = own ?? {};
  const write =
    typeof format === "object" && ("notation" in format || "style" in format)
      ? new Intl.NumberFormat(context.locale, format).format
      : valueWriter(fields, column, context).text;
  return Math.min(WIDEST_TICK, Math.max(...ends.map((end) => widthOf(write(end)))));
}
