import type { FieldRule, ValueMapping } from "herceg/fields";
import { family, isMeasure, isNumber, type VizColumn } from "../columns.ts";
import type { BuildInput } from "../contracts.ts";
import { amountsOf, carriedAsDigits, quartilesOf, writeDigits } from "../exact.ts";
import { formatOf } from "../fields.ts";
import type { IssueList } from "../issues.ts";
import type { CommonSettings } from "../settings.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import { shapeOf } from "../suitability.ts";
import type { HercegTable } from "../table.ts";
import { wordsOf } from "../words.ts";
import { type SaidAmount, sayApproximate } from "./amounts.ts";
import { isFormatChosen, valueNames } from "./common.ts";

/**
 * What charts of how a number spreads in each group share (a box plot, a
 * violin): which columns group the rows, which number spreads, what each
 * takes when no one has chosen, and which results have neither.
 */

/** A grouping such a chart draws a shape for each value of: names that are not each row's own key. */
export const isSpreadGroup = (column: VizColumn): boolean =>
  (family(column) === "string" || family(column) === "boolean") && column.semanticType !== "key";

/** A number whose values spread: not a key, which names rows. */
export const isSpreadValue = (column: VizColumn): boolean =>
  isNumber(column) && column.semanticType !== "key";

/**
 * Why a result cannot show how a number spreads in each group, or
 * undefined where it can. A summary has one number for each group, whose
 * spread is lost: `summary` says so in the chart's own words.
 */
export function needsSpread(
  columns: readonly VizColumn[],
  stats: ResultStats,
  summary: string,
): string | undefined {
  const shape = shapeOf(columns, stats);
  if (shape.summary && columns.some((column) => column.kind === "aggregation")) {
    return summary;
  }
  const grouped = columns.some(isSpreadGroup);
  if (shape.numbers.length === 0) {
    return grouped
      ? "Needs rows with a number."
      : "Needs rows with a number and a grouping of names.";
  }
  return grouped ? undefined : "Needs rows with a grouping of names.";
}

/**
 * The grouping drawn when no one has chosen: one of a few values,
 * categories first, then the one with most values; else the first.
 */
export function spreadGroup(columns: readonly VizColumn[], stats: ResultStats): string | null {
  const candidates = columns
    .filter(isSpreadGroup)
    .map((column) => ({ column, values: statsOf(stats, column.name).distinct }))
    .filter(({ values }) => values >= 2 && values <= 20)
    .sort(
      (a, b) =>
        Number(b.column.semanticType === "category") -
          Number(a.column.semanticType === "category") || b.values - a.values,
    );
  return candidates[0]?.column.name ?? columns.find(isSpreadGroup)?.name ?? null;
}

/**
 * The number drawn when no one has chosen: the measure with the most
 * distinct values; where there is none, the first column `otherwise` takes.
 */
export function spreadValue(
  columns: readonly VizColumn[],
  stats: ResultStats,
  otherwise: (column: VizColumn) => boolean = isSpreadValue,
): string | null {
  const spread = columns
    .filter(isMeasure)
    .sort((a, b) => statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct);
  return (spread[0] ?? columns.find(otherwise))?.name ?? null;
}

/** The most groups whose exact quartiles a notice gives: a line's worth. */
const MOST_QUARTILES = 3;

/**
 * How the quartiles and the median of each group are written, to the last
 * digit. Herceg works them out between the doubles the rows are drawn at,
 * and writes each through the column's mappings: the rules returned map
 * each such double to what lies there of the numbers' own digits. Half way
 * between two whole numbers is written as that ("4.5"), where no one chose
 * how the column's numbers are written. Where a row's value stands at such
 * a double, or two groups' quartiles do and differ, it can be written one
 * way alone: the value's stays, and a notice gives the groups' own.
 */
export function quartileRules(
  input: BuildInput<CommonSettings>,
  { group, value }: { group: VizColumn; value: VizColumn },
  source: HercegTable,
  issues: IssueList,
): FieldRule[] {
  const whole = value.baseType === "integer" && !isFormatChosen(value, input.settings.columns);
  // A double between two others is as exact as they are.
  if (!whole && !carriedAsDigits(value)) return [];
  const amount = amountsOf(input.result, value.name);
  const places = source.numbers(value.name);
  const { codes, dictionary } = source.categories(group.name);
  const groups = new Map<number, number[]>();
  for (let row = 0; row < source.length; row++) {
    const [place = Number.NaN, code = -1] = [places[row], codes[row]];
    if (code < 0 || !Number.isFinite(place)) continue;
    const held = groups.get(code);
    if (held === undefined) groups.set(code, [place]);
    else held.push(place);
  }
  const own = formatOf(input.fields, value.name);
  const format = whole && typeof own === "object" ? { ...own, maximumFractionDigits: 2 } : own;
  const write = (digits: string) => writeDigits(digits, format, input.context.locale);
  const drawn = new Set([...groups.values()].flat());
  const texts = new Map<number, string>();
  const rounded: SaidAmount[] = [];
  let rows = 0;
  const say = wordsOf(input.context);
  const nameOf = valueNames(input.fields, group.name);
  for (const [code, held] of groups) {
    // Places are in their values' order.
    held.sort((a, b) => a - b);
    const quartiles = quartilesOf(held.length, (rank) => amount(held[rank] ?? 0));
    let told = true;
    quartiles.forEach((digits, index) => {
      const place = between(held, (index + 1) / 4);
      const text = write(digits);
      const written = drawn.has(place) ? write(amount(place)) : texts.get(place);
      if (written === undefined) texts.set(place, text);
      else if (written !== text) told = false;
    });
    if (told) continue;
    rows += held.length;
    const key = dictionary[code] ?? "";
    const [low, median, high] = quartiles.map(write);
    rounded.push({
      near: true,
      words: () =>
        say("{group}: median {median}, quartiles {low} to {high}", {
          group: nameOf(key),
          median: median ?? "",
          low: low ?? "",
          high: high ?? "",
        }),
    });
  }
  sayApproximate(issues, value, rows, rounded.slice(0, MOST_QUARTILES));
  if (texts.size === 0) return [];
  let mappings: readonly ValueMapping[] = [];
  for (const rule of input.fields) {
    if (rule.match === value.name && rule.mappings !== undefined) mappings = rule.mappings || [];
  }
  const placed = [...texts].map(([place, text]): ValueMapping => ({ value: place, text }));
  return [{ match: value.name, mappings: [...mappings, ...placed] }];
}

/** Where a share of the way through sorted doubles lies, in doubles, as Herceg works it out. */
function between(sorted: readonly number[], share: number): number {
  const rank = (sorted.length - 1) * share;
  const at = Math.floor(rank);
  const below = sorted[at] ?? 0;
  const past = rank - at;
  return past === 0 ? below : below + ((sorted[at + 1] ?? below) - below) * past;
}
