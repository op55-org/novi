import { NoviError } from "@novi/core";
import {
  type ChartConfig,
  type ColumnInput,
  encodedCategory,
  estimateText,
  type Format,
  table,
  time,
} from "herceg";
import type { FieldRule, ValueMapping } from "herceg/fields";
import { displayOf } from "herceg/fields";
import { columnNamed, family, type VizColumn } from "../columns.ts";
import type { BuildInput, VizContext } from "../contracts.ts";
import { formatOf, missingText, timeFormat, valueWriter } from "../fields.ts";
import type { ResultStats } from "../stats.ts";
import { statsOf } from "../stats.ts";
import { EMPTY, type HercegTable } from "../table.ts";
import { themeFor } from "../theme.ts";
import { wordsOf } from "../words.ts";

/** Helpers every chart's build shares. */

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

/** A field's numbers as a plain array view; NaN for missing values. */
export function numbersOf(table: HercegTable, field: string): ArrayLike<number> {
  return table.numbers(field);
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
  const chosen = measures.some(
    (column) =>
      (column.display !== undefined && column.display.format !== undefined) ||
      settingsColumns[column.name]?.display?.format !== undefined,
  );
  if (chosen) return undefined;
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
export const isTimeAxis = (column: VizColumn): boolean => family(column) === "temporal";

/**
 * Units whose buckets Herceg's calendar labels name as their own column
 * does, and whose starts it ticks (`ticks: { finest }`): a tick of each
 * is the start of its bucket, written to the unit. Quarters are no unit of
 * Herceg's, and its weeks start on Mondays where Novi's start on the day
 * the data source sets, so neither is one.
 */
const CALENDAR_UNITS = ["minute", "hour", "day", "month", "year"] as const;
type CalendarUnit = (typeof CALENDAR_UNITS)[number];
const isCalendarUnit = (unit: string): unit is CalendarUnit =>
  (CALENDAR_UNITS as readonly string[]).includes(unit);

/**
 * How a time axis writes its ticks. Buckets of a calendar unit (a minute,
 * an hour, a day, a month, a year) and instants of none take Herceg's
 * calendar labels: the first written whole, with its year and a time's
 * day, the others to the unit, a boundary as the larger unit ("Feb 2024 ·
 * Mar · Apr", "Mar 10, 2024, 09:00 · 10:00"), and a lone tick as its
 * bucket reads ("Jan 2026", "2026"). So the year is said once, and again
 * where a year starts, never on every tick. Their ticks go no finer than
 * the unit (`finest`; left to itself Herceg ticks four months by their
 * weeks), and step by larger ones where labels would meet. Quarters and
 * weeks, which no calendar label names ("Q1 2024", a week by its first
 * day), and a format a person chose, are written as the column writes
 * them, whole at each tick, which Herceg thins to fit.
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
  const byUnit =
    own !== undefined &&
    typeof format === "object" &&
    "time" in format &&
    format.time === own &&
    Object.keys(format).length === 1;
  if (!byUnit || unit === undefined || !isCalendarUnit(unit)) return { format };
  return { ticks: { finest: unit } };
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
export function isWhole(column: Pick<VizColumn, "baseType" | "binning">): boolean {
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

/** The measure's values are all zero or more. */
export function nonNegative(stats: ResultStats, column: string): boolean {
  const { min } = statsOf(stats, column);
  return min === null || (typeof min === "number" && min >= 0);
}

/** The format the rules give a column, for tiles that write values outside a chart. */
export { formatOf };

/**
 * The most of a drawing a legend takes: of its height above or below the
 * plot (Herceg's `maxShare`, which leaves out a legend that would take
 * more), of its width beside it (past which it goes below the plot). The
 * marks keep their room.
 */
export const LEGEND_SHARE = 1 / 3;

/**
 * A drawing at least this tall keeps its legend whatever share it takes:
 * an expanded card, on a phone too, and a question's page are a closer
 * look, where the series are always named.
 */
export const ALWAYS_A_LEGEND = 400;

/**
 * The legend for a placement, naming `names` (one entry each): none for
 * one series. On a small card or a phone a legend beside the plot goes
 * below it, where Herceg wraps its entries; one beside the plot wider than
 * its share goes below it too. Below a drawing as tall as an expanded card
 * (`ALWAYS_A_LEGEND`), Herceg leaves out a legend that would take more
 * than its share of the drawing (`LEGEND_SHARE`), measured as it lays the
 * legend out.
 */
export function legendOption(
  place: "top" | "bottom" | "right" | "none",
  names: readonly string[],
  context: Pick<VizContext, "width" | "height">,
): false | { place: { side: "top" | "bottom" | "right" }; maxShare?: number } {
  if (place === "none" || names.length < 2) return false;
  let side = isSmall(context) && place === "right" ? "bottom" : place;
  if (side === "right" && legendWidth(names) > context.width * LEGEND_SHARE) side = "bottom";
  return context.height < ALWAYS_A_LEGEND
    ? { place: { side }, maxShare: LEGEND_SHARE }
    : { place: { side } };
}

/*
 * The width a legend beside the plot takes, estimated as Herceg lays an
 * entry out: a 10 px swatch and 6 px before its name, written at 12 px,
 * and 8 px from the plot. Its widest entry decides it. Herceg exports no
 * measure of a legend, and leaving one out (`maxShare`) is not moving it
 * below, so the side is Novi's estimate, with Herceg's text estimate.
 */
const LEGEND_FONT = "12px sans-serif";

function legendWidth(names: readonly string[]): number {
  return Math.max(...names.map((name) => 10 + 6 + estimateText(name, LEGEND_FONT))) + 8;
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
    return { table: source, fields: [...input.fields], titles: {} };
  }
  const values = source.numbers(column.name);
  const write = valueWriter(input.fields, column, {
    locale: input.context.locale,
    timeZone: input.result.timeZone,
  });
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const titles: Record<string, string> = {};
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
  const columns: Record<string, ColumnInput> = {};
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
  return { table: table(columns, { origin: source }), fields, titles };
}
