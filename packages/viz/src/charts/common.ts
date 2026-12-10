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
 * ("20K", "1.5M") so ticks stay narrow; tooltips keep the full value.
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

/**
 * How Herceg writes a number with no format of its own ("as charts write
 * numbers"): two digits past the point, or three significant ones where
 * that says more. `test/formats.test.ts` holds it to Herceg's own writing.
 */
export const WRITTEN_IN_FULL = {
  maximumFractionDigits: 2,
  maximumSignificantDigits: 3,
  roundingPriority: "morePrecision",
} as const satisfies Intl.NumberFormatOptions;

/**
 * A value axis' format (`valueAxisFormat`), and the field rules that keep
 * every value its measures write in full where Novi shortens the ticks
 * ("48.2K", a share): a tooltip, the keyboard, and a value label write a
 * measure's value by its field's format before its axis' (Herceg's guide,
 * "Fields"), so each measure with no format of its own is given the one
 * Herceg writes it in anyway. An axis may shorten; nothing that names one
 * value does. A measure with a format of its own keeps it.
 */
export function axisFormats(
  format: Format | undefined,
  measures: readonly VizColumn[],
  rules: readonly FieldRule[],
): { axis: { format?: Format }; fields: FieldRule[] } {
  if (format === undefined) return { axis: {}, fields: [] };
  return {
    axis: { format },
    fields: measures
      .filter((column) => formatOf(rules, column.name) === undefined)
      .map((column) => ({ match: column.name, format: WRITTEN_IN_FULL })),
  };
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
 * does: a tick of each is the start of its bucket, written to the unit,
 * and a lone one as finely as its value needs. A year's lone tick would
 * read as its January ("Jan 2026"), so years keep their own "2026".
 */
const CALENDAR_UNITS: ReadonlySet<string> = new Set(["minute", "hour", "day", "month"]);

/**
 * How a time axis writes its ticks. Buckets of a calendar unit (a minute,
 * an hour, a day, a month) and instants of none take Herceg's calendar
 * labels: the first written whole, with its year and a time's day, the
 * others to the unit, a boundary as the larger unit ("Feb 2024 · Mar ·
 * Apr", "Mar 10, 2024, 09:00 · 10:00"), and a lone tick as finely as it
 * needs ("Jan 2026", not "2026"). So the year is said once, and again
 * where a year starts, never on every tick. Their ticks are asked for by
 * the buckets' count, so Herceg steps no finer than the unit (left to
 * itself it ticks four months by their weeks), and fewer where labels
 * would meet. Years ("2026"), quarters and weeks, which no calendar label
 * names ("Q1 2024", a week by its first day), and a format a person chose,
 * are written as the column writes them, whole at each tick, which Herceg
 * thins to fit.
 */
export function timeAxisFormat(
  rules: readonly FieldRule[],
  column: VizColumn,
  stats: ResultStats,
): { format?: Format; ticks?: { count: number } } {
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
  if (!byUnit || unit === undefined || !CALENDAR_UNITS.has(unit)) return { format };
  const { distinct, distinctCapped } = statsOf(stats, column.name);
  return distinctCapped ? {} : { ticks: { count: Math.max(1, distinct) } };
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
 * Ticks at whole numbers for an axis of whole numbers spanning a dozen or
 * fewer (quantities 1 to 5), as many as their labels fit: left to itself
 * the axis would tick at halves, which an integer format writes as the
 * whole numbers beside them. Herceg takes no "whole numbers only"; asking
 * for no more ticks than the span has whole numbers keeps every round step
 * it chooses (1, 2, 5, ...) whole, and it still asks for fewer where their
 * labels would meet (its guide, "Axes": automatic ticks).
 */
export function wholeTicks(column: VizColumn, stats: ResultStats): { ticks?: { count: number } } {
  if (column.baseType !== "integer" || family(column) !== "number" || column.binning) return {};
  const { min, max } = statsOf(stats, column.name);
  if (typeof min !== "number" || typeof max !== "number" || max - min > 12) return {};
  return { ticks: { count: Math.max(1, max - min) } };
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
 * plot, of its width beside it. Past it the legend is left out, so the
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
 * its share goes below it too. A legend that would take more than its
 * share of the drawing (`LEGEND_SHARE`) is left out, but in a drawing as
 * tall as an expanded card (`ALWAYS_A_LEGEND`).
 */
export function legendOption(
  place: "top" | "bottom" | "right" | "none",
  names: readonly string[],
  context: Pick<VizContext, "width" | "height">,
): false | { place: { side: "top" | "bottom" | "right" } } {
  if (place === "none" || names.length < 2) return false;
  let side = isSmall(context) && place === "right" ? "bottom" : place;
  if (side === "right" && legendWidth(names) > context.width * LEGEND_SHARE) side = "bottom";
  if (side === "right") return { place: { side } };
  return context.height < ALWAYS_A_LEGEND &&
    legendHeight(names, context.width) > context.height * LEGEND_SHARE
    ? false
    : { place: { side } };
}

/*
 * A legend's room, estimated as Herceg lays its entries out: a 10 px
 * swatch and 6 px before each name, written at 12 px; 16 px between
 * entries of a row, which wraps at the drawing's width less its edges;
 * rows 4 px apart, 8 px from the plot. Herceg exports no measure of a
 * legend, so the estimate is Novi's, with Herceg's text estimate.
 */
const LEGEND_FONT = "12px sans-serif";
const entryWidth = (name: string) => 10 + 6 + estimateText(name, LEGEND_FONT);

/** The width a legend beside the plot takes: its widest entry and its gap. */
function legendWidth(names: readonly string[]): number {
  return Math.max(...names.map(entryWidth)) + 8;
}

/** The height a legend above or below the plot takes, wrapped at `width`. */
function legendHeight(names: readonly string[], width: number): number {
  const wrap = width - 16;
  let rows = 0;
  let row = Number.POSITIVE_INFINITY;
  for (const name of names) {
    const own = entryWidth(name);
    if (row + 16 + own > wrap) {
      rows++;
      row = own;
    } else row += 16 + own;
  }
  return rows * 15 + (rows - 1) * 4 + 8;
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
