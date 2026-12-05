import { NoviError } from "@novi/core";
import type { ChartConfig, Format } from "herceg";
import type { FieldRule, ValueMapping } from "herceg/fields";
import { displayOf } from "herceg/fields";
import { columnNamed, family, type VizColumn } from "../columns.ts";
import type { BuildInput, VizContext } from "../contracts.ts";
import { formatOf } from "../fields.ts";
import type { IssueList } from "../issues.ts";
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
 * What a chart's options start from: theme, time zone, locale, and the
 * description, which ends with `notes`, what `issues` say of rows left
 * out, and whether the result was cut short.
 */
export function baseOptions(
  input: Pick<BuildInput<unknown>, "context" | "result" | "fields">,
  settings: { title: string; description: string },
  extra: { notes?: readonly string[]; issues?: IssueList } = {},
): Omit<ChartConfig, "marks"> {
  const { context, result } = input;
  const notes = [...(extra.notes ?? []), ...(extra.issues?.messages ?? [])];
  if (result.truncated) notes.push(truncationNote(result.rowCount, context));
  const description = [settings.description.trim(), ...notes]
    .filter((text) => text !== "")
    .join(" ");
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

/** "Showing the first 2,000 rows." */
export function truncationNote(
  rowCount: number,
  context: Pick<VizContext, "locale" | "translate">,
): string {
  return wordsOf(context)("Showing the first {count} rows.", { count: rowCount });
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
 * Whether a drawing is for a small card. Below 360 by 220 pixels charts
 * keep their room for the data: no legend (tooltips and the description
 * still name the series), no axis titles, no names beside pie slices, and
 * no values written along lines.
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
 * fewer (quantities 1 to 5): left to itself the axis would tick at halves,
 * which an integer format writes as the whole numbers beside them.
 */
export function wholeTicks(column: VizColumn, stats: ResultStats): { ticks?: { every: number } } {
  if (column.baseType !== "integer" || family(column) !== "number" || column.binning) return {};
  const { min, max } = statsOf(stats, column.name);
  if (typeof min !== "number" || typeof max !== "number" || max - min > 12) return {};
  return { ticks: { every: 1 } };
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

/** The legend for a placement: none for one series, and none on a small card. */
export function legendOption(
  place: "top" | "bottom" | "right" | "none",
  count: number,
  context: Pick<VizContext, "width" | "height">,
): false | { place: { side: "top" | "bottom" | "right" } } {
  if (place === "none" || count < 2 || isSmall(context)) return false;
  if (place === "right") return { place: { side: "right" } };
  if (place === "bottom") return { place: { side: "bottom" } };
  return { place: { side: "top" } };
}
