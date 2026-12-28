import { type ColumnInput, category, table, time } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { VizColumn } from "../columns.ts";
import type { BuildInput, VizContext } from "../contracts.ts";
import {
  addExactly,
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
import { type HercegTable, ownFields } from "../table.ts";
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
 * than their sum (2^53 - 1 and 2 are doubles, and their sum is not). A
 * chart that says the `whole` of its parts too needs them where that, or a
 * part of one row, does: the whole is then said to be near, and each part
 * by its digits beside it.
 */
export function sumsNeedDigits(
  input: BuildInput<unknown>,
  source: HercegTable,
  measure: VizColumn,
  fields: readonly FieldRule[],
  parts: readonly Part[],
  { whole = false }: { whole?: boolean } = {},
): boolean {
  if (carriedAsDigits(measure)) return true;
  const format = formatOf(fields, measure.name);
  const values = source.numbers(measure.name);
  const reads = (rows: readonly number[], amount: string | null) =>
    amount !== null && readsOtherwise(addedUp(values, rows), amount, format, input.context.locale);
  return (
    parts.some(({ rows, amount }) => (whole || rows.length > 1) && reads(rows, amount)) ||
    (whole && wholeAmount(input, source, measure, fields, values).near)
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
 * double only where one reads as the amount. Every amount a chart says is
 * written by it, whichever way it is said: a title or a tooltip, a label,
 * the description, the keyboard's words, a notice, a picture.
 */
export function amountWriter(
  fields: readonly FieldRule[],
  column: VizColumn,
  context: Pick<VizContext, "locale" | "timeZone">,
): (amount: string) => string {
  const format = formatOf(fields, column.name);
  const write = valueWriter(fields, column, context);
  return (amount) => {
    const value = Number(amount);
    // Past every double an amount has its digits alone.
    return carriedAsDigits(column) ||
      !Number.isFinite(value) ||
      readsOtherwise(value, amount, format, context.locale)
      ? writeDigits(amount, format, context.locale)
      : write.amount(value);
  };
}

/**
 * Writes a value of the column, given as its double, as `amountWriter`
 * writes the amount it is; one that a mapping names, by the mapping.
 */
export function ownWriter(
  input: BuildInput<unknown>,
  fields: readonly FieldRule[],
  column: VizColumn,
): (value: number) => string {
  const write = valueWriter(fields, column, input.context);
  const amount = amountWriter(fields, column, input.context);
  const digits = amountsOf(input.result, column.name);
  return (value) => {
    const text = write.text(value);
    return text === write.amount(value) ? amount(digits(value)) : text;
  };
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
  const text = amountWriter(fields, measure, input.context);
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
  const reading = ownFields(input.result)("reading");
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

/** How a number is written where it is only near the amount it stands for. */
const NEAR = { number: ",.2~f", prefix: "≈" } as const;

/** The most amounts said beside approximate ones. */
const MOST_EXAMPLES = 6;

/** An amount a chart says, and whether the double it is said from reads as another. */
export interface SaidAmount {
  /** Its name and the amount itself, by `amountWriter`: "Total 9,007,199,254,740,993". */
  words: () => string;
  near: boolean;
}

/** The amounts said beside a chart's approximate ones: those that read as others first. */
const examplesOf = (amounts: readonly SaidAmount[]): string =>
  [...amounts.filter((one) => one.near), ...amounts.filter((one) => !one.near)]
    .slice(0, MOST_EXAMPLES)
    .map((one) => one.words())
    .join(", ");

/**
 * What a chart says where Herceg reads its amounts off the places they are
 * drawn at. A mark's sentence in the description, and the keyboard's word
 * for where an item stands, write the place's double in the axis' format,
 * and no mapping of a field reaches them. `items` are the things drawn,
 * each with the doubles it stands at beside their amounts, and its own
 * words for those amounts.
 *
 * Undefined where every place reads as its amount; else the format of the
 * axis' values, which says they are near, and the sentence that gives the
 * amounts themselves (`ChartDrawing.said`).
 */
export function nearPlaces(
  input: BuildInput<unknown>,
  column: VizColumn,
  fields: readonly FieldRule[],
  items: readonly {
    places: readonly { value: number; amount: string }[];
    words: () => string;
  }[],
): { tooltipFormat: typeof NEAR; said: string } | undefined {
  const format = formatOf(fields, column.name);
  const amounts = items.map(({ places, words }) => ({
    words,
    near: places.some(({ value, amount }) =>
      readsOtherwise(value, amount, format, input.context.locale),
    ),
  }));
  if (!amounts.some((one) => one.near)) return undefined;
  return {
    tooltipFormat: NEAR,
    said: wordsOf(input.context)("From the original values: {examples}.", {
      examples: examplesOf(amounts),
    }),
  };
}

/**
 * Says beside a chart that some of the amounts Herceg writes for it are
 * approximate, and gives the amounts themselves. Nothing where every one
 * reads as itself.
 */
export function sayApproximate(
  issues: IssueList,
  measure: VizColumn,
  rows: number,
  amounts: readonly SaidAmount[],
): boolean {
  if (!amounts.some((one) => one.near)) return false;
  issues.add("approximate", measure.name, rows, { words: { examples: examplesOf(amounts) } });
  return true;
}

/**
 * The whole of what a chart draws, where Herceg says it: its digits, and
 * whether the double Herceg adds up from the `drawn` ones reads as another
 * number. Herceg adds them one by one, or as fractions of the largest.
 */
function wholeAmount(
  input: BuildInput<unknown>,
  source: HercegTable,
  measure: VizColumn,
  fields: readonly FieldRule[],
  drawn: ArrayLike<number>,
): SaidAmount {
  const amount = partsOf(input, source, [], measure.name)[0]?.amount ?? "0";
  const values = Array.from(drawn).filter(Number.isFinite);
  const largest = values.reduce((most, value) => Math.max(most, value), 0);
  const format = formatOf(fields, measure.name);
  const total = values.reduce((sum, value) => sum + value, 0);
  const sums = [
    total,
    largest > 0 ? largest * values.reduce((sum, value) => sum + value / largest, 0) : 0,
  ];
  const write = amountWriter(fields, measure, input.context);
  return {
    words: () => `${wordsOf(input.context)("Total")} ${write(amount)}`,
    near: sums.some((sum) => readsOtherwise(sum, amount, format, input.context.locale)),
  };
}

/** What one mark's rows share: the values of some fields, or a key of the rows' own with its name. */
type PartsBy =
  | readonly string[]
  | { key: (row: number) => string | number; name: (row: number) => string };

/**
 * A layout's own labels and description, and a histogram's, always format
 * doubles. Nodes at several depths and flow ends can also have no single
 * row for a tooltip field. Name the approximation and give a short list of
 * exact totals: of the parts `axes` make (none where the chart makes its own,
 * of any rows), and of the whole, where the chart says one of the values it
 * is given (`drawn`).
 */
export function layoutAmounts(
  input: BuildInput<unknown>,
  issues: IssueList,
  source: HercegTable,
  measure: VizColumn,
  fields: FieldRule[],
  axes: readonly PartsBy[],
  drawn?: ArrayLike<number>,
) {
  const exact = carriedAsDigits(measure);
  const values = source.numbers(measure.name);
  if (!exact && sumAsDoubles(values)) return [];
  const format = formatOf(fields, measure.name);
  const amount = amountsOf(input.result, measure.name);
  const write = amountWriter(fields, measure, input.context);
  const placedElsewhere = (row: number) =>
    amountDiffers(amount(values[row] ?? 0), values[row] ?? 0);
  const said: SaidAmount[] = [];
  if (drawn) {
    const whole = wholeAmount(input, source, measure, fields, drawn);
    // Parts the chart makes itself (bins it chooses) are not known here: any of them may be off.
    const off =
      axes.length === 0 &&
      (!addExactly(values) || (exact && Array.from(values, (_, row) => row).some(placedElsewhere)));
    said.push({ ...whole, near: whole.near || off });
  }
  for (const by of axes) {
    const { key, name } = "key" in by ? by : { key: by, name: namesOf(source, by, fields) };
    for (const part of partsOf(input, source, key, measure.name)) {
      if (part.amount === null) continue;
      const own = part.amount;
      const placed = addedUp(values, part.rows);
      said.push({
        words: () => `${name(part.rows[0] ?? 0)} ${write(own)}`,
        near: exact
          ? amountDiffers(own, placed) || part.rows.some(placedElsewhere)
          : readsOtherwise(placed, own, format, input.context.locale),
      });
    }
  }
  const rounded = sayApproximate(issues, measure, source.length, said);
  // The native layout ignores mappings in labels and descriptions.
  // Keep a declared format and identify other rounded readings in place.
  return rounded && !format ? [{ match: measure.name, format: NEAR }] : [];
}

/** The names of a row's values of some fields, outermost first: "London / Retail". */
function namesOf(source: HercegTable, by: readonly string[], fields: readonly FieldRule[]) {
  const writers = by.map((name) => valueNames(fields, name));
  return (row: number) =>
    by.map((field, i) => writers[i]?.(String(source.value(field, row)))).join(" / ");
}

/** Whether a double writes otherwise than the amount it stands for. */
export function amountDiffers(amount: string, value: number): boolean {
  return digitsOf(value) !== amount || (Number.isInteger(value) && String(value) !== amount);
}
