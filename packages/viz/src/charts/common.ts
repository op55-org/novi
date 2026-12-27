import { NoviError, zonedParts } from "@novi/core";
import {
  type ChartConfig,
  type ColumnInput,
  encodedCategory,
  estimateText,
  type Format,
  time,
} from "herceg";
import type { FieldRule, ValueMapping } from "herceg/fields";
import { displayOf } from "herceg/fields";
import { colorScale } from "../colors.ts";
import { columnNamed, family, type VizColumn } from "../columns.ts";
import type { BuildInput, Drawing, SeriesInfo, VizContext } from "../contracts.ts";
import { formatOf, missingText, timeFormat, valueWriter } from "../fields.ts";
import { IssueList, tableOf } from "../issues.ts";
import { ownValue, recordByName } from "../records.ts";
import type { SeriesSettings } from "../settings.ts";
import type { ResultStats } from "../stats.ts";
import { statsOf } from "../stats.ts";
import { EMPTY, type HercegTable } from "../table.ts";
import { type Appearance, themeFor } from "../theme.ts";
import { wordsOf } from "../words.ts";

/** Helpers every chart's build shares. */

/**
 * The interaction of a chart whose view a person moves (a street map's): a
 * mouse drags it, and the wheel zooms it with Control or Command. One finger
 * drawn over it scrolls the page, as over any other chart; two move and zoom
 * it, as the buttons Herceg draws in its corner do. Every chart that zooms or
 * pans takes this one, or a finger that lands on it holds the page still.
 */
export const MOVABLE_VIEW = {
  zoom: true,
  bindings: [{ gesture: { type: "drag", pointer: "touch" }, action: { type: "pageScroll" } }],
} as const satisfies ChartConfig["interaction"];

/** The column a resolved setting names; throws when a definition's own resolve let a gap through. */
export function requireColumn(
  columns: readonly VizColumn[],
  name: string | null,
  what: string,
): VizColumn {
  const column = columnNamed(columns, name);
  if (column === undefined) {
    throw new NoviError(
      "unsupported",
      `This chart needs ${what}. Choose one in the chart's settings.`,
    );
  }
  return column;
}

/**
 * The values of a category field in the order rows first hold them, the
 * empty group's key (`EMPTY`) last, as its band and legend entry come after
 * the named ones.
 */
export function categoryValues(table: HercegTable, field: string): string[] {
  const { codes, dictionary } = table.categories(field);
  const seen = new Set<number>();
  const values: string[] = [];
  let empty = false;
  for (let row = 0; row < table.length; row++) {
    const code = codes[row] ?? -1;
    if (code < 0 || seen.has(code)) continue;
    seen.add(code);
    const label = dictionary[code];
    if (label === EMPTY) empty = true;
    else if (label !== undefined) values.push(label);
  }
  if (empty) values.push(EMPTY);
  return values;
}

/**
 * How a category field's values are named where a chart lists them (its
 * series' names): through the rules, so a person's titles, "Yes" and "No",
 * and the empty group's "(empty)" read as in the legend.
 */
export function valueNames(rules: readonly FieldRule[], field: string): (value: string) => string {
  const display = displayOf(rules, { field, kind: "category" });
  return (value) => display.text(value);
}

/**
 * What a chart's options start from: theme, time zone, locale, fields, and
 * the person's description. `drawWith` ends the description with what the
 * drawing says of itself (`Drawn.notices`): the rows it does not draw as
 * they are, and the settings it could not use as saved.
 */
export function baseOptions(
  input: Pick<BuildInput<unknown>, "context" | "result" | "fields">,
  settings: { title: string; description: string },
): Omit<ChartConfig, "marks"> {
  const { context, result } = input;
  const description = settings.description.trim();
  const options: Omit<ChartConfig, "marks"> = {
    theme: themeFor(context.theme),
    timeZone: result.timeZone,
    locale: context.locale,
    fields: input.fields,
  };
  // In the app the card draws the title; output without a page draws its own.
  if (context.mode === "static" && settings.title.trim() !== "") options.title = settings.title;
  if (description !== "") options.description = description;
  if (context.mode === "static") options.animation = false;
  return options;
}

/** Whether someone chose how a column's values are written: in the data model, or in the chart's settings. */
export const isFormatChosen = (
  column: VizColumn,
  settingsColumns: Readonly<Record<string, { display?: Record<string, unknown> | undefined }>>,
): boolean =>
  column.display?.format !== undefined ||
  ownValue(settingsColumns, column.name)?.display?.format !== undefined;

/**
 * The format a value axis writes ticks in: the measures' own where a
 * person or the field's metadata chose one, else large numbers short
 * ("20K", "1.5M") so ticks stay narrow. It writes the ticks alone: a
 * tooltip, the keyboard, and a value label write each value as its field
 * does (Herceg's guide, "How inspected values are written").
 */
export function valueAxisFormat(
  measures: readonly VizColumn[],
  settingsColumns: Readonly<Record<string, { display?: Record<string, unknown> | undefined }>>,
  stats: ResultStats,
  extent?: readonly [number, number],
): Format | undefined {
  if (measures.some((column) => isFormatChosen(column, settingsColumns))) return undefined;
  if (measures.some((column) => column.semanticType === "percentage")) return undefined;
  let largest = 0;
  if (extent !== undefined) largest = Math.max(Math.abs(extent[0]), Math.abs(extent[1]));
  for (const column of measures) {
    const { min, max } = statsOf(stats, column.name);
    if (typeof min === "number") largest = Math.max(largest, Math.abs(min));
    if (typeof max === "number") largest = Math.max(largest, Math.abs(max));
  }
  if (largest >= 10_000) return { notation: "compact", maximumFractionDigits: 1 };
  // Amounts are written to the cent; ticks need no zeros after the point.
  if (measures.some((column) => column.semanticType === "currency"))
    return { maximumFractionDigits: 2 };
  return undefined;
}

/**
 * What a person chose for a chart's values, by the value: the colors and
 * the titles they gave, and the scale that colors every value, theirs in
 * the colors they chose.
 */
export function chosenFor(
  keys: readonly string[],
  { seriesSettings }: { seriesSettings: Readonly<Record<string, SeriesSettings>> },
  appearance: Appearance,
) {
  const overrides = recordByName<string>();
  const titles = recordByName<string>();
  for (const key of keys) {
    const own = seriesSettings[key];
    if (own?.color) overrides[key] = own.color;
    if (own?.title) titles[key] = own.title;
  }
  return { overrides, titles, scale: colorScale(keys, appearance, overrides) };
}

/** A chart's series as its legend lists them and its settings offer them: a key's name and color. */
export const seriesInfo = (
  keys: readonly string[],
  name: (key: string) => string,
  { map }: { map: Readonly<Record<string, string>> },
): SeriesInfo[] => keys.map((key) => ({ key, label: name(key), color: map[key] ?? "" }));

/** Rules that name series values (a person's titles for them), kept with the column's own mappings. */
export function withSeriesTitles(
  rules: readonly FieldRule[],
  column: string,
  titles: Readonly<Record<string, string>>,
): FieldRule[] {
  const entries = Object.entries(titles);
  if (entries.length === 0) return [...rules];
  let existing: readonly ValueMapping[] = [];
  for (const rule of rules) {
    if (rule.match === column && Array.isArray(rule.mappings)) existing = rule.mappings;
  }
  const mappings: ValueMapping[] = [
    ...entries.map(([value, text]) => ({ value, text })),
    ...existing.filter(
      (mapping) => !("value" in mapping && entries.some(([value]) => value === mapping.value)),
    ),
  ];
  return [...rules, { match: column, mappings }];
}

/** Rules that rename measures (a person's titles for wide series). */
export function withMeasureTitles(
  rules: readonly FieldRule[],
  titles: Readonly<Record<string, string>>,
): FieldRule[] {
  return [...rules, ...Object.entries(titles).map(([match, label]) => ({ match, label }))];
}

/** Whether a column is drawn along a time axis. */
const isTimeAxis = (column: VizColumn): boolean => family(column) === "temporal";

/**
 * Units whose buckets Herceg's calendar labels name as their own column
 * does, and whose starts it ticks (`ticks: { finest }`, and coarser steps
 * on the same boundaries): a tick of each is the start of a bucket. Weeks
 * start on the chart's `weekStart` (`weekStartOf`), quarters in January.
 */
const CALENDAR_UNITS = ["minute", "hour", "day", "week", "month", "quarter", "year"] as const;
type CalendarUnit = (typeof CALENDAR_UNITS)[number];
const isCalendarUnit = (unit: string): unit is CalendarUnit =>
  (CALENDAR_UNITS as readonly string[]).includes(unit);

/**
 * How a time axis writes its ticks, and where they stand: at its buckets'
 * starts, never between (`finest`, its unit). Buckets of a unit and
 * instants of none take Herceg's calendar labels: the first written whole,
 * with its year and a time's day, the others to the unit, a boundary as
 * the larger unit ("Feb 2024 · Mar · Apr", "Q1 2025 · Q2 · Q3", "Mar 10,
 * 2024, 09:00 · 10:00"), and a lone tick as its bucket reads ("Jan 2026",
 * "2026"). So the year is said once, and again where it changes between
 * ticks, weeks stepping past a new year included ("Oct 28 · Mar 17,
 * 2025"), never on every tick. Their ticks step by larger units where
 * labels would meet. A format a person chose is written as the column
 * writes it, whole at each tick.
 */
export function timeAxisFormat(
  rules: readonly FieldRule[],
  column: VizColumn,
): { format?: Format; ticks?: { finest: CalendarUnit } } {
  if (!isTimeAxis(column)) return {};
  const format = formatOf(rules, column.name);
  if (format === undefined) return {};
  const own = timeFormat(column);
  const unit = column.unit ?? (column.baseType === "date" ? "day" : undefined);
  const ticks = unit !== undefined && isCalendarUnit(unit) ? { finest: unit } : undefined;
  const byUnit =
    own !== undefined &&
    typeof format === "object" &&
    "time" in format &&
    format.time === own &&
    Object.keys(format).length === 1;
  if (byUnit && ticks !== undefined) return { ticks };
  return { format, ...(ticks !== undefined ? { ticks } : {}) };
}

/** Herceg's names of the days a week may start on, from Sunday. */
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** A chart whose weeks start on a day (0 for Sunday), as Herceg takes it. */
export function weeksFrom(day: number): Pick<ChartConfig, "weekStart"> {
  const name = WEEKDAYS[day];
  return name === undefined ? {} : { weekStart: name };
}

/**
 * The day a chart's weeks start on (Herceg's `weekStart`), for a time
 * axis of week buckets: the weekday its first bucket starts on, in the
 * result's zone. The buckets are what is drawn, so they say it, in a
 * result that does not (`ResultSet.weekStart`) too.
 */
export function weekStartOf(
  column: VizColumn,
  first: number | undefined,
  timeZone: string,
): Pick<ChartConfig, "weekStart"> {
  if (column.unit !== "week" || first === undefined) return {};
  return weeksFrom(zonedParts(first, timeZone).weekday);
}

/** The first time a table's field holds, where it holds one. */
export function firstTime(source: HercegTable, field: string): number | undefined {
  if (source.kind(field) !== "time") return undefined;
  const values = source.numbers(field);
  for (let row = 0; row < source.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Whether a drawing is for a small card or a phone. Below 360 by 220
 * pixels charts keep their room for the data: no axis titles, no names
 * beside pie slices (a legend names them instead), and no values written
 * along lines. A legend stays where it takes its share (`legendOption`).
 */
export function isSmall(context: Pick<VizContext, "width" | "height">): boolean {
  return context.width < 360 || context.height < 220;
}

/** An axis' title, where it has one and there is room for it. */
export function axisTitle(
  text: string,
  context: Pick<VizContext, "width" | "height">,
): { title?: string } {
  return text.trim() !== "" && !isSmall(context) ? { title: text } : {};
}

/**
 * Whether a measure holds whole numbers alone, as its base type says: a
 * count, a distinct count, and a sum, least, or greatest of whole numbers
 * are integers by the query library's rules (`describe`), and so is a
 * whole-number column itself. An average of whole numbers is not.
 */
function isWhole(column: Pick<VizColumn, "baseType" | "binning">): boolean {
  if (column.baseType !== "integer") return false;
  const bins = column.binning;
  return bins === undefined || (Number.isInteger(bins.width) && Number.isInteger(bins.origin));
}

/**
 * A value axis' ticks where every measure on it is whole: none between
 * whole numbers (Herceg's `finest: 1`, which still steps by 2, 5, 10, ...
 * where labels would meet), over the axis' own span, zero included where
 * it starts at zero. `"rows"` stands for a count of rows a mark makes
 * itself (a histogram's). None on a logarithmic axis, whose ticks are
 * powers of ten, nor on one of shares.
 */
export function wholeTicks(
  measures: readonly (Pick<VizColumn, "baseType" | "binning"> | "rows")[],
  axis: { log?: boolean; shares?: boolean } = {},
): { ticks?: { finest: number } } {
  if (axis.log || axis.shares || measures.length === 0) return {};
  return measures.every((measure) => measure === "rows" || isWhole(measure))
    ? { ticks: { finest: 1 } }
    : {};
}

/** A round number at or above `value`: 1, 2, 2.5, 5 times a power of ten. */
export function niceCeil(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) {
    if (step * power >= value) return step * power;
  }
  return 10 * power;
}

/**
 * The most of a drawing's height a legend above or below the plot takes:
 * a third in a card (`LEGEND_SHARE`), half in a drawing as tall as an
 * expanded card or a question's page, and in any whose taller entries a
 * finger presses (`LEGEND_SHARE_MOST`), so the plot keeps the rest at every
 * size. Beside the plot a legend takes at most a
 * third of the width, past which it goes below.
 */
const LEGEND_SHARE = 1 / 3;
const LEGEND_SHARE_MOST = 1 / 2;

/** A drawing at least this tall is a closer look (an expanded card, a page): its legend may take more. */
export const ALWAYS_A_LEGEND = 400;

/** The share of a drawing's height its legend takes at most. */
const legendShare = ({ height, touch }: Pick<VizContext, "height" | "touch">): number =>
  touch || height >= ALWAYS_A_LEGEND ? LEGEND_SHARE_MOST : LEGEND_SHARE;

/**
 * Where a legend left out for room is said: in the drawing's issues, by
 * the column whose values are the series (or the measure), of the rows
 * the series draw.
 */
export interface LegendSaid {
  issues: IssueList;
  column: string;
  rows: number;
}

/** A key a mark draws beside its series' names: its points' sizes, say. */
export interface LegendKey {
  mark: string;
  channel: "size" | "symbol" | "color";
}

/** A legend for a placement, as Herceg takes it. */
export type LegendOption =
  | false
  | { place: { side: "top" | "bottom" | "right" }; maxShare: number; exclude?: LegendKey[] };

/**
 * The legend for a placement, naming `names` (one entry each) and drawing
 * `keys`, the other keys its marks draw (a map's or bubbles' sizes): none
 * where a person turned it off, nor for one series and no other key. On a
 * small card or a phone the other keys are left out, one by one, and the
 * series' names kept; a legend beside the plot goes below it, where Herceg
 * wraps its entries; one beside the plot wider than its share, or taller
 * than the drawing, goes below too. Above or below, a legend of names
 * deeper than its share of the drawing (Novi's estimate of how Herceg lays
 * it out, `legendDepth`) is left out, and `said` gets the notice that the
 * series are drawn without one; their names stay in tooltips, and in a
 * larger drawing. Herceg's `maxShare` holds a share half as large again
 * should a page's fonts lay the legend out deeper, so a plot is never
 * pushed out of its drawing. `below` is the axis under the plot, if its title
 * may have several lines; `pressed`, whether pressing an entry hides its
 * series: a key of colors that only explains stays as tall as its text.
 */
export function legendOption(
  place: "top" | "bottom" | "right" | "none",
  names: readonly string[],
  context: Pick<VizContext, "width" | "height" | "touch">,
  said?: LegendSaid,
  keys: readonly LegendKey[] = [],
  below: ChartConfig["x"] = {},
  pressed = true,
): LegendOption {
  if (place === "none") return false;
  const small = isSmall(context);
  const named = names.length >= 2;
  if (!named && keys.length === 0) return false;
  const flow = pressed ? context : { ...context, touch: false };
  let side = small && place === "right" ? "bottom" : place;
  const room = legendRoom(context, below);
  const share = legendShare(context);
  // Herceg's own measure, half as much again, should a page's fonts lay
  // the legend out deeper than the estimate.
  const most = Math.min(1, share * 1.5);
  // Keys alone: Herceg draws no entry for a single series beside them.
  if (!named) return { place: { side }, maxShare: most };
  if (
    side === "right" &&
    (legendWidth(names) > context.width * LEGEND_SHARE || verticalDepth(names, flow) > room)
  ) {
    side = "bottom";
  }
  if (side !== "right" && legendDepth(names, flow) + LEGEND_GAP > share * room) {
    said?.issues.add("unnamed", said.column, said.rows, { count: names.length });
    return false;
  }
  return { place: { side }, maxShare: most };
}

/*
 * A legend as Herceg lays one out (its guide "Legends"): each entry a
 * 10 px swatch, 6 px, and its name written at 12 px; entries 16 px apart
 * in rows as wide as the drawing, rows 4 px apart, each 15 px tall, or 24
 * where a finger presses them; 8 px from the plot. Herceg exports no measure
 * of a legend, and Novi must know before drawing whether it leaves one out,
 * to say so; the estimate uses Herceg's text estimate, and the suite holds it
 * to Herceg's own layout (`test/sizes.ts`).
 */
const LEGEND_FONT = "12px sans-serif";
const LEGEND_SWATCH = 10;
const LEGEND_LABEL_GAP = 6;
const LEGEND_ENTRY_GAP = 16;
const LEGEND_ROW_GAP = 4;
const LEGEND_LINE = 15;
const LEGEND_TOUCH_ENTRY = 24;
const LEGEND_GAP = 8;
/** The drawing's own padding, above and below what it lays out, and an axis' depth below the plot. */
const LEGEND_PADDING = 16;
const AXIS_DEPTH = 20;

/**
 * The plot's height with no legend: the drawing less its padding, an axis,
 * and what lines the title of the axis below has past its first.
 */
function legendRoom({ height }: Pick<VizContext, "height">, below: ChartConfig["x"]): number {
  const title = typeof below?.title === "string" ? below.title : "";
  const more = LEGEND_LINE * (title.split("\n").length - 1);
  return height - LEGEND_PADDING - AXIS_DEPTH - more;
}

function textWidth(name: string): number {
  return Math.max(...name.split("\n").map((line) => estimateText(line, LEGEND_FONT)));
}

function entryWidth(name: string): number {
  return LEGEND_SWATCH + LEGEND_LABEL_GAP + textWidth(name);
}

/** The height of an entry, whose name may be of several lines. */
function entryHeight(name: string, { touch }: Pick<VizContext, "touch">): number {
  return (
    Math.max(LEGEND_LINE, touch ? LEGEND_TOUCH_ENTRY : 0) +
    LEGEND_LINE * (name.split("\n").length - 1)
  );
}

/** The width a legend of `names` takes beside the plot, its gap among it. */
export function legendWidth(names: readonly string[]): number {
  return Math.max(...names.map(entryWidth)) + LEGEND_GAP;
}

/**
 * The height a legend of `names` takes above or below the plot of a
 * drawing, its gap to the plot aside: its entries flowed into rows as wide
 * as the drawing less its padding.
 */
export function legendDepth(
  names: readonly string[],
  context: Pick<VizContext, "width" | "touch">,
): number {
  const wrap = context.width - LEGEND_PADDING;
  let depth = 0;
  let height = 0;
  let x = 0;
  for (const name of names) {
    const entry = entryWidth(name);
    if (x > 0 && x + entry > wrap) {
      depth += height + LEGEND_ROW_GAP;
      x = 0;
      height = 0;
    }
    height = Math.max(height, entryHeight(name, context));
    x += entry + LEGEND_ENTRY_GAP;
  }
  return depth + height;
}

function verticalDepth(names: readonly string[], context: Pick<VizContext, "touch">): number {
  return names.reduce((total, name) => total + entryHeight(name, context) + LEGEND_ROW_GAP, 0);
}

/**
 * Budget a point key once the marks supply its field and range of radii.
 * What is left out is counted before the chart is drawn, so that the
 * drawing says so itself. Allow for a separate row holding the title and
 * up to three labelled circles, each at the largest radius. If that would
 * crowd out the names, keep the names alone.
 */
export function fitSizeKeys(drawing: Drawing, input: BuildInput<unknown>): Drawing {
  if (drawing.kind !== "chart") return drawing;
  const { legend, marks } = drawing.options;
  const unnamed = drawing.issues?.some((issue) => issue.reason === "unnamed");
  if (!legend && !unnamed) return drawing;
  const { context, fields, result, table } = input;
  const issues = new IssueList(input);
  const exclude: LegendKey[] = [];
  const names = drawing.series.length >= 2 ? drawing.series.map((series) => series.label) : [];
  const side =
    legend && typeof legend === "object" && legend.place && "side" in legend.place
      ? legend.place.side
      : undefined;
  const room = legendRoom(context, drawing.options.x);
  const share = legendShare(context);
  for (const { spec } of marks) {
    if (!spec.id || !("size" in spec) || typeof spec.size !== "string") continue;
    const column = columnNamed(result.columns, spec.size);
    const range = column && table.extent(column.name);
    if (!column || !range) continue;
    const writer = valueWriter(fields, column, context);
    const title = writer.label;
    const radius =
      "radiusRange" in spec && Array.isArray(spec.radiusRange) ? Math.max(...spec.radiusRange) : 22;
    const values = [range[0], range[1] / 4, range[1] / 2, range[1]].map(writer.text);
    const labelWidth = Math.max(...values.map(textWidth));
    const entry = 2 * radius + LEGEND_LABEL_GAP + labelWidth;
    const height = Math.max(
      2 * radius + 2,
      ...values.map((value) => LEGEND_LINE * value.split("\n").length),
    );
    const titleHeight = LEGEND_LINE * title.split("\n").length;
    const fits =
      side === "right"
        ? Math.max(textWidth(title), entry) + LEGEND_GAP <= LEGEND_SHARE * context.width &&
          verticalDepth(names, context) + titleHeight + 3 * height + 4 * LEGEND_ROW_GAP <= room
        : textWidth(title) + 3 * (12 + entry) <= context.width - LEGEND_PADDING &&
          legendDepth(names, context) +
            LEGEND_ROW_GAP +
            Math.max(titleHeight, height) +
            LEGEND_GAP <=
            share * room;
    if (!unnamed && !isSmall(context) && fits) continue;
    exclude.push({ mark: spec.id, channel: "size" });
    issues.add("size-key", column.name, result.rowCount);
  }
  if (!exclude.length) return drawing;
  return {
    ...drawing,
    options: {
      ...drawing.options,
      legend:
        !names.length || !legend || typeof legend !== "object" ? false : { ...legend, exclude },
    },
    issues: [...(drawing.issues ?? []), ...issues.issues],
  };
}

/**
 * The chart's table with `column`, a number or a time, holding its values
 * as names, so it can split series or color marks (Herceg splits by
 * categories only): each value's key is its digits (a time's epoch
 * milliseconds), a missing one the empty group's key, last; `titles`
 * writes each key as the column's display writes the value. A click on
 * one stands for the value, not the key (see `clickedValues`). The table
 * as it is where the column is already a category.
 */
export function withNames(
  input: Pick<BuildInput<unknown>, "fields" | "context" | "result">,
  source: HercegTable,
  column: VizColumn,
): { table: HercegTable; fields: FieldRule[]; titles: Record<string, string> } {
  if (source.kind(column.name) === "category") {
    return { table: source, fields: [...input.fields], titles: recordByName() };
  }
  const values = source.numbers(column.name);
  const write = valueWriter(input.fields, column, {
    locale: input.context.locale,
    timeZone: input.result.timeZone,
  });
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const titles = recordByName<string>();
  const codes = new Int32Array(source.length);
  let empty = false;
  for (let row = 0; row < source.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (!Number.isFinite(value)) {
      codes[row] = -2;
      empty = true;
      continue;
    }
    const key = String(value);
    let code = index.get(key);
    if (code === undefined) {
      code = dictionary.length;
      dictionary.push(key);
      index.set(key, code);
      titles[key] = write.text(value);
    }
    codes[row] = code;
  }
  if (empty) {
    const code = dictionary.length;
    dictionary.push(EMPTY);
    for (let row = 0; row < codes.length; row++) if (codes[row] === -2) codes[row] = code;
  }
  const columns = recordByName<ColumnInput>();
  for (const { name } of input.result.columns) {
    if (name === column.name) {
      columns[name] = encodedCategory(codes, dictionary);
      continue;
    }
    const kind = source.kind(name);
    if (kind === "category") {
      const own = source.categories(name);
      columns[name] = encodedCategory(Int32Array.from(own.codes), [...own.dictionary]);
    } else {
      const numbers = Float64Array.from(source.numbers(name));
      columns[name] = kind === "time" ? time(numbers) : numbers;
    }
  }
  // The column's rules keep what a category takes: its name, missing text, and link.
  const fields: FieldRule[] = input.fields.map((rule) => {
    if (rule.match !== column.name) return rule;
    const {
      format: _format,
      min: _min,
      max: _max,
      thresholds: _thresholds,
      mappings: _mappings,
      ...kept
    } = rule;
    return kept;
  });
  const missing = missingText(input.fields, column.name) ?? wordsOf(input.context)("(empty)");
  fields.push({ match: column.name, mappings: [{ value: EMPTY, text: missing }] });
  return { table: tableOf(columns, source), fields, titles };
}
