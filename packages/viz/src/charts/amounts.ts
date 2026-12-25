import { type ColumnInput, category, table, time } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { VizColumn } from "../columns.ts";
import type { BuildInput, VizContext } from "../contracts.ts";
import {
  amountsOf,
  carriedAsDigits,
  compareDigits,
  digitsOf,
  exactColumn,
  readsOtherwise,
  shareOf,
  sumAsDoubles,
  sumDigits,
  writeDigits,
} from "../exact.ts";
import { formatOf, mappingsOf, valueWriter } from "../fields.ts";
import { columnsOf, type IssueList, originalRow } from "../issues.ts";
import type { HercegTable } from "../table.ts";
import { wordsOf } from "../words.ts";
import { valueNames } from "./common.ts";
import { shareText } from "./single.ts";

/** One combination of keys and the contributing rows in the mark's table. */
export interface Part {
  rows: number[];
  amount: string | null;
}

/**
 * Combine amounts before placing them: the rows alike in every field of
 * `by`, or those it gives one key (a time's day). A cell with no finite
 * values stays empty.
 */
export function partsOf(
  input: BuildInput<unknown>,
  source: HercegTable,
  by: readonly string[] | ((row: number) => string | number),
  field: string,
): Part[] {
  const amount = amountsOf(input.result, field);
  const groups = new Map<string | number, Part>();
  const values = source.numbers(field);
  const keyOf =
    typeof by === "function"
      ? by
      : (row: number) => JSON.stringify(by.map((name) => source.value(name, row)));
  for (let row = 0; row < source.length; row++) {
    const key = keyOf(row);
    let group = groups.get(key);
    if (!group) {
      group = { rows: [], amount: null };
      groups.set(key, group);
    }
    group.rows.push(row);
    const value = values[row] ?? NaN;
    if (!Number.isFinite(value)) continue;
    group.amount = group.amount === null ? amount(value) : sumDigits([group.amount, amount(value)]);
  }
  return [...groups.values()];
}

/**
 * Whether a chart's sums are to be drawn from their digits (`summedRows`)
 * and not left to Herceg, which adds doubles: the column's own values are
 * carried as digits, or doubles added one by one read as another number
 * than their sum (2^53 - 1 and 2 are doubles, and their sum is not).
 */
export function sumsNeedDigits(
  input: BuildInput<unknown>,
  source: HercegTable,
  measure: VizColumn,
  fields: readonly FieldRule[],
  parts: readonly Part[],
): boolean {
  if (carriedAsDigits(measure)) return true;
  const format = formatOf(fields, measure.name);
  const values = source.numbers(measure.name);
  return parts.some(
    ({ rows, amount }) =>
      rows.length > 1 &&
      amount !== null &&
      readsOtherwise(addedUp(values, rows), amount, format, input.context.locale),
  );
}

/** Some rows' values added as doubles, one by one, as Herceg adds them. */
function addedUp(values: ArrayLike<number>, rows: readonly number[]): number {
  return rows.reduce((total, row) => {
    const value = values[row] ?? NaN;
    return Number.isFinite(value) ? total + value : total;
  }, 0);
}

/**
 * Writes an amount worked out from a column's values (a total, a balance, a
 * difference), given as its digits, as the column writes its own: through a
 * double only where one reads as the amount.
 */
export function amountWriter(
  fields: readonly FieldRule[],
  column: VizColumn,
  context: Pick<VizContext, "locale" | "timeZone">,
): (amount: string) => string {
  const format = formatOf(fields, column.name);
  const write = valueWriter(fields, column, context);
  return (amount) =>
    carriedAsDigits(column) || readsOtherwise(Number(amount), amount, format, context.locale)
      ? writeDigits(amount, format, context.locale)
      : write.amount(Number(amount));
}

/**
 * One row per mark, with its input rows and the written amount separate
 * from its coordinate. The first field of `by` holds each part's own value
 * in place of its rows', where `names` or `times` give one. `added` are
 * columns of the drawing's own, a value for each part (its shape on a map).
 */
export function summedRows(
  input: BuildInput<unknown>,
  source: HercegTable,
  by: readonly string[],
  measure: VizColumn,
  fields: FieldRule[],
  options?: {
    parts?: Part[];
    names?: string[];
    times?: readonly number[];
    added?: Readonly<Record<string, ColumnInput>>;
    shares?: "whole" | "first" | "largest";
  },
) {
  const parts = options?.parts ?? partsOf(input, source, by, measure.name);
  const first = parts.map((part) => part.rows[0] ?? 0);
  const columns = columnsOf(source, first, by);
  const name = by[0] ?? "";
  if (options?.names) columns[name] = category(options.names);
  if (options?.times) columns[name] = time(Float64Array.from(options.times));
  const totals = parts.map((part) => part.amount);
  const { values } = exactColumn(totals, totals.length);
  columns[measure.name] = values;
  const format = formatOf(fields, measure.name);
  const text = (amount: string) => writeDigits(amount, format, input.context.locale);
  // Every total of a column carried as digits, and any other that no double reads as.
  const exact = carriedAsDigits(measure);
  const mappings = parts.flatMap(({ amount }, i) => {
    const value = values[i] ?? NaN;
    return amount !== null && (exact || readsOtherwise(value, amount, format, input.context.locale))
      ? [{ value, text: text(amount) }]
      : [];
  });
  const own = exact ? [] : mappingsOf(fields, measure.name);
  const rules = mappings.length
    ? [...fields, { match: measure.name, mappings: [...own, ...mappings] }]
    : fields;
  const members = parts.map((part) => part.rows.map((row) => originalRow(source, row)));
  const reading = "\ue000reading";
  if (options?.shares) {
    const order =
      options.shares === "largest"
        ? [...parts].sort((a, b) => compareDigits(b.amount ?? "0", a.amount ?? "0"))
        : parts;
    const amounts = order.map((part) => part.amount ?? "0");
    const whole = options.shares === "whole" ? sumDigits(amounts) : (amounts[0] ?? "0");
    const percent = (amount: string, whole: string) =>
      shareText(shareOf(amount, whole), input.context.locale);
    const say = wordsOf(input.context);
    const label = valueNames(fields, name);
    const readings = new Map<Part, string>();
    for (const [i, part] of order.entries()) {
      const amount = part.amount ?? "0";
      const key = options.names?.[i] ?? String(source.value(name, part.rows[0] ?? 0));
      let line = say("{name}: {amount}", { name: label(key), amount: text(amount) });
      if (whole !== "0" && (i || options.shares === "whole")) {
        const share = percent(amount, whole);
        line +=
          options.shares === "whole"
            ? ` (${share})`
            : say(", {share} of the first stage", { share });
      }
      const previous = amounts[i - 1];
      if (options.shares !== "whole" && i > 1 && previous && previous !== "0")
        line += say(", {share} of the previous", {
          share: percent(amount, previous),
        });
      readings.set(part, line);
    }
    columns[reading] = category(parts.map((part) => readings.get(part) ?? ""));
  }
  return {
    table: table({ ...columns, ...options?.added }, { origin: source }),
    members,
    fields: rules,
    tooltip: { content: [{ field: reading }] },
  };
}

/**
 * A layout's own labels and description always format doubles. Nodes at
 * several depths and flow ends can also have no single row for a tooltip
 * field. Name the approximation and give a short list of exact totals.
 */
export function layoutAmounts(
  input: BuildInput<unknown>,
  issues: IssueList,
  source: HercegTable,
  measure: VizColumn,
  fields: FieldRule[],
  axes: readonly (readonly string[])[],
) {
  const exact = carriedAsDigits(measure);
  const values = source.numbers(measure.name);
  if (!exact && sumAsDoubles(values)) return [];
  const examples: string[] = [];
  const format = formatOf(fields, measure.name);
  let rounded = false;
  const amount = amountsOf(input.result, measure.name);
  // Shares of the whole can round even when each individual amount fits.
  for (const by of exact ? [...axes, []] : axes) {
    const writers = by.map((name) => valueNames(fields, name));
    for (const part of partsOf(input, source, by, measure.name)) {
      if (part.amount === null) continue;
      const placed = addedUp(values, part.rows);
      if (
        exact
          ? amountDiffers(part.amount, placed) ||
            part.rows.some((row) => amountDiffers(amount(values[row] ?? 0), values[row] ?? 0))
          : readsOtherwise(placed, part.amount, format, input.context.locale)
      )
        rounded = true;
      if (by.length && examples.length < MOST_EXAMPLES) {
        const name = by
          .map((field, i) => writers[i]?.(String(source.value(field, part.rows[0] ?? 0))))
          .join(" / ");
        examples.push(`${name} ${writeDigits(part.amount, format, input.context.locale)}`);
      }
    }
  }
  if (!rounded) return [];
  sayApproximate(issues, measure, source.length, examples);
  // The native layout ignores mappings in labels and descriptions.
  // Keep a declared format and identify other rounded readings in place.
  return format ? [] : [{ match: measure.name, format: { number: ",.2~f", prefix: "≈" } }];
}

/** The most amounts a notice of approximate ones gives from the original values: a line's worth. */
const MOST_EXAMPLES = 6;

/**
 * Says that amounts Herceg writes itself, of so many rows, are rounded,
 * with what the original values give: "North 9,007,199,254,740,993".
 */
export function sayApproximate(
  issues: IssueList,
  measure: VizColumn,
  rows: number,
  examples: readonly string[],
): void {
  issues.add("approximate", measure.name, rows, {
    words: { examples: examples.slice(0, MOST_EXAMPLES).join(", ") },
  });
}

/** Whether a double writes otherwise than the amount it stands for. */
export function amountDiffers(amount: string, value: number): boolean {
  return digitsOf(value) !== amount || (Number.isInteger(value) && String(value) !== amount);
}
