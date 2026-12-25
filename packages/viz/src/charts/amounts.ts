import { category, table } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { VizColumn } from "../columns.ts";
import type { BuildInput } from "../contracts.ts";
import {
  amountsOf,
  carriedAsDigits,
  compareDigits,
  digitsOf,
  exactColumn,
  shareOf,
  sumDigits,
  writeDigits,
} from "../exact.ts";
import { formatOf } from "../fields.ts";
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

/** Combine amounts before placing them. A cell with no finite values stays empty. */
export function partsOf(
  input: BuildInput<unknown>,
  source: HercegTable,
  by: readonly string[],
  field: string,
): Part[] {
  const amount = amountsOf(input.result, field);
  const groups = new Map<string, Part>();
  const values = source.numbers(field);
  for (let row = 0; row < source.length; row++) {
    const key = JSON.stringify(by.map((name) => source.value(name, row)));
    let group = groups.get(key);
    if (!group) {
      group = { rows: [], amount: null };
      groups.set(key, group);
    }
    group.rows.push(row);
    const value = values[row] ?? NaN;
    if (Number.isFinite(value)) group.amount = sumDigits([group.amount ?? "0", amount(value)]);
  }
  return [...groups.values()];
}

/** One row per mark, with its input rows and the written amount separate from its coordinate. */
export function summedRows(
  input: BuildInput<unknown>,
  source: HercegTable,
  by: readonly string[],
  measure: VizColumn,
  fields: FieldRule[],
  options?: {
    parts?: Part[];
    names?: string[];
    shares?: "whole" | "first" | "largest";
  },
) {
  const parts = options?.parts ?? partsOf(input, source, by, measure.name);
  const first = parts.map((part) => part.rows[0] ?? 0);
  const columns = columnsOf(source, first, by);
  const name = by[0] ?? "";
  if (options?.names) columns[name] = category(options.names);
  const totals = parts.map((part) => part.amount);
  const { values } = exactColumn(totals, totals.length);
  columns[measure.name] = values;
  const format = formatOf(fields, measure.name);
  const text = (amount: string) => writeDigits(amount, format, input.context.locale);
  const mappings = parts.flatMap(({ amount }, i) =>
    amount === null ? [] : [{ value: values[i] ?? NaN, text: text(amount) }],
  );
  const rules = carriedAsDigits(measure) ? [...fields, { match: measure.name, mappings }] : fields;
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
    table: table(columns, { origin: source }),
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
  if (!carriedAsDigits(measure)) return [];
  const examples: string[] = [];
  const format = formatOf(fields, measure.name);
  let rounded = false;
  const amount = amountsOf(input.result, measure.name);
  const values = source.numbers(measure.name);
  // Shares of the whole can round even when each individual amount fits.
  for (const by of [...axes, []]) {
    const writers = by.map((name) => valueNames(fields, name));
    for (const part of partsOf(input, source, by, measure.name)) {
      if (part.amount === null) continue;
      const placed = part.rows.reduce((total, row) => total + (values[row] ?? 0), 0);
      if (
        amountDiffers(part.amount, placed) ||
        part.rows.some((row) => amountDiffers(amount(values[row] ?? 0), values[row] ?? 0))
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
