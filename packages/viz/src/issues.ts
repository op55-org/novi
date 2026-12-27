import { valueAt } from "@novi/core";
import { type ColumnInput, encodedCategory, table, time } from "herceg";
import type { FieldRule } from "herceg/fields";
import { columnNamed, type VizColumn } from "./columns.ts";
import type { BuildInput, DrawingIssue, DrawingIssueReason } from "./contracts.ts";
import { carriedAsDigits, digitsOf } from "./exact.ts";
import { labelOf } from "./fields.ts";
import { recordByName } from "./records.ts";
import { type HercegTable, resultOf } from "./table.ts";
import { type Translate, wordsOf } from "./words.ts";

/**
 * Counting the rows a drawing leaves out. Every row of a result is drawn,
 * or the drawing says how many were not and why (`DrawingIssue`). A
 * missing key of a grouping is never a reason: it is the empty group. What
 * a row can lack is a number the drawing must place: a time on a time axis,
 * a number on a number axis, coordinates, a size, a part's amount.
 */

/**
 * What a row needs of a number or time column to be drawn:
 *
 * | Need | A row is drawn with |
 * | --- | --- |
 * | `value` | A finite number: a place on a time or number axis, a price, an amount it cannot do without. |
 * | `finite` | A finite number or none: a measure, where none is a gap (a line's break, a bar's empty place). |
 * | `zero-or-more` | A finite number of zero or more: a part of a whole, a size, a weight. |
 * | `positive` | A finite number above zero: a flow's width. |
 * | `latitude` | A finite number from −90 to 90: where a place is north or south. |
 * | `longitude` | A finite number from −180 to 180: where a place is east or west. |
 */
export type Need = "value" | "finite" | "zero-or-more" | "positive" | "latitude" | "longitude";

/** A column a drawing places, and what it needs of each row's value. */
export interface Needed {
  column: string;
  need: Need;
}

/** Why a value does not meet a need, or undefined where it does. */
export function unmet(value: number, need: Need): DrawingIssueReason | undefined {
  if (Number.isNaN(value)) return need === "finite" ? undefined : "missing";
  if (!Number.isFinite(value)) return "infinite";
  if (need === "zero-or-more" && value < 0) return "negative";
  if (need === "positive" && value <= 0) return "not-positive";
  if (need === "latitude" && Math.abs(value) > 90) return "no-place";
  if (need === "longitude" && Math.abs(value) > 180) return "no-place";
  return undefined;
}

/**
 * What a drawing says of rows it does not draw as they are, by reason, in
 * English: `{count}` rows, `{column}` the column's name, `{place}` the
 * columns a place is of.
 */
export const ISSUE_MESSAGES: Readonly<Record<DrawingIssueReason, string>> = {
  missing: "{count} rows have no {column} and are not shown.",
  infinite: "{count} rows have an infinite {column} and are not shown.",
  "too-large": "{count} rows have a {column} too large to draw and are not shown.",
  negative: "{count} rows have a negative {column} and are not shown.",
  "not-positive": "{count} rows have a {column} of zero or less and are not shown.",
  "no-place": "{count} rows have a {column} that no place has and are not shown.",
  "not-on-map": "{count} rows have a {column} that is not on the map and are not shown.",
  unpaired: "{count} rows have no other {column} to compare with and are not shown.",
  repeated: "{count} rows have the same {place} as a later row; the later one is shown.",
  cycle: "{count} rows flow back to where they came from and are not shown.",
  "outside-range":
    "{count} rows have an open or close outside their low and high and are not shown.",
  "beyond-first": "Only the first of {count} rows is shown.",
  earlier: "{count} earlier periods are not shown.",
  "ends-early": "{count} rows end before they start and are not shown.",
  "no-room": "{count} rows are not shown, for want of room.",
  open: "{count} rows have no {column} and are drawn as still open.",
  "cut-off": "{count} rows go past the ends set for the axis and are cut off.",
  shared: "{count} rows share a cell, and values of {column} cannot be combined.",
  gathered: "{count} smaller slices are gathered as “{other}”.",
  "small-group":
    "{count} rows are not shown: their {column} is not among the {limit} with the most rows.",
  folded: "{count} rows are of smaller groups, drawn as part of the group around them.",
  "thin-link": "{count} rows are not shown: their links are not among the {limit} widest.",
  loop: "{count} rows link something to itself and are not shown.",
  "no-link": "{count} rows have no {column}: what they name is drawn with no link.",
  "rounded-shares": "Shares of {column} in the chart are approximate.",
  approximate:
    "Some {column} labels and totals are approximate. From the original values: {examples}.",
  lossy: "{column} values are approximate because the data source rounded them.",
  unread: "Some {column} values could not be read and appear as missing.",
  "not-finite": "Some {column} values are infinite or cannot be shown, and appear as missing.",
  "size-key": "Point size shows {column}. There is no room for its key.",
  "color-key": "Color shows {column}. There is no room for its key.",
  unnamed:
    "{count} series are drawn with no legend, for want of room to name them; point at one to see its name.",
  unbalanced: "{step} is drawn at its own amount, {amount}; the steps before it add up to {total}.",
  "goal-outside": "{goal} ({value}) is outside what the chart shows.",
};

/** Days a calendar has no room for are its earliest: what they are said in, counted as days. */
export const DAYS_WITHOUT_ROOM = "{count} earlier days are not shown, for want of room.";

/**
 * What is said for want of room: another size of the same drawing (its
 * picture, an expanded card) may have room, and says otherwise.
 */
export const SAID_FOR_ROOM: ReadonlySet<string> = new Set([
  ISSUE_MESSAGES.unnamed,
  ISSUE_MESSAGES["size-key"],
  ISSUE_MESSAGES["color-key"],
  ISSUE_MESSAGES["no-room"],
  DAYS_WITHOUT_ROOM,
]);

/** A dial's ends are its own, not an axis': what its rows past them are said in. */
const PAST_DIAL = "{count} rows go past the ends set for the dial and are cut off.";

/**
 * Reasons whose rows are drawn, only not as they are: cut off at a set
 * end, still open where they have no end, gathered with others into one
 * part, of series a legend does not name, a balance the steps before it
 * do not add up to, naming a thing linked to nothing, in the group around
 * theirs alone, of a column whose values the data source rounded or that
 * arrived missing for being infinite, not a number, or not readable as the
 * column's type, or without a goal their axis cannot show.
 */
export const DRAWN_OTHERWISE: ReadonlySet<DrawingIssueReason> = new Set([
  "cut-off",
  "open",
  "gathered",
  "unnamed",
  "approximate",
  "rounded-shares",
  "lossy",
  "unread",
  "not-finite",
  "size-key",
  "color-key",
  "unbalanced",
  "no-link",
  "folded",
  "goal-outside",
]);

/** What else an issue's words say, besides its rows and column. */
export interface IssueDetail {
  /** The columns a place is of, where rows repeat a place (`repeated`). */
  place?: readonly string[];
  /** Where the ends rows pass are: an axis' (the default), or a dial's (`cut-off`). */
  ends?: "axis" | "dial";
  /** What is counted, where it is not rows: a pie's slices gathered (`gathered`), series unnamed (`unnamed`), a calendar's days (`no-room`). */
  count?: number;
  /** What has no room: rows (the default), or a calendar's earliest days (`no-room`). */
  without?: "rows" | "days";
  /**
   * Values the words name, written: a balance and the sum before it
   * (`unbalanced`) and a goal (`goal-outside`), as their columns write
   * them, and the most a drawing has room for (the `limit` of
   * `small-group` and `thin-link`).
   */
  words?: Readonly<Record<string, string>>;
}

/**
 * The issues of one drawing, as they are found: rows counted by reason and
 * column, written in the context's words with the columns' labels.
 */
export class IssueList {
  readonly #say: Translate;
  readonly #fields: readonly FieldRule[];
  readonly #columns: readonly VizColumn[];
  readonly #found: {
    reason: DrawingIssueReason;
    column: string;
    rows: number;
    detail: IssueDetail;
  }[] = [];

  constructor(input: Pick<BuildInput<unknown>, "context" | "fields" | "result">) {
    this.#say = wordsOf(input.context);
    this.#fields = input.fields;
    this.#columns = input.result.columns;
  }

  /** Counts `rows` more rows left out for a reason, by a column. */
  add(reason: DrawingIssueReason, column: string, rows: number, detail: IssueDetail = {}): void {
    if (rows <= 0) return;
    const same = this.#found.find((entry) => entry.reason === reason && entry.column === column);
    if (same) {
      same.rows += rows;
      if (detail.count !== undefined) same.detail.count = (same.detail.count ?? 0) + detail.count;
    } else this.#found.push({ reason, column, rows, detail: { ...detail } });
  }

  /** Whether rows are counted for a reason, by a column. */
  has(reason: DrawingIssueReason, column: string): boolean {
    return this.#found.some((entry) => entry.reason === reason && entry.column === column);
  }

  /** How many rows are counted as not drawn: those cut off or gathered aside. */
  get left(): number {
    return this.#found.reduce(
      (sum, entry) => sum + (DRAWN_OTHERWISE.has(entry.reason) ? 0 : entry.rows),
      0,
    );
  }

  /**
   * The issues, each with its message, in the order they change the
   * reading most: rows not drawn, then rows drawn otherwise (cut off at a
   * set end, gathered), each as found.
   */
  get issues(): DrawingIssue[] {
    const ordered = [
      ...this.#found.filter((entry) => !DRAWN_OTHERWISE.has(entry.reason)),
      ...this.#found.filter((entry) => DRAWN_OTHERWISE.has(entry.reason)),
    ];
    return ordered.map(({ reason, column, rows, detail }) => {
      // A tile's count is of every row; the others count the rows meant.
      const count = detail.count ?? (reason === "beyond-first" ? rows + 1 : rows);
      const source =
        reason === "cut-off" && detail.ends === "dial"
          ? PAST_DIAL
          : reason === "no-room" && detail.without === "days"
            ? DAYS_WITHOUT_ROOM
            : ISSUE_MESSAGES[reason];
      const place = (detail.place ?? []).map((name) => this.#label(name));
      return {
        rows,
        column,
        reason,
        source,
        message: this.#say(source, {
          count,
          column: this.#label(column),
          place:
            place.length === 2
              ? this.#say("{first} and {second}", { first: place[0] ?? "", second: place[1] ?? "" })
              : place.join(", "),
          other: this.#say("Other"),
          ...detail.words,
        }),
      };
    });
  }

  /** The name people see for a column of the result. */
  #label(name: string): string {
    const found = columnNamed(this.#columns, name);
    return found ? labelOf(this.#fields, found) : name;
  }
}

/**
 * Which rows of a table meet what a drawing needs of them: a flag per row
 * (1 drawn, 0 left out), each row left out counted in `issues` once, by
 * the first need it does not meet. A number carried as digits past every
 * double has no place, as a missing one has none, and is said to be too
 * large rather than missing.
 */
export function rowsMeeting(
  source: HercegTable,
  needs: readonly Needed[],
  issues: IssueList,
): Uint8Array {
  const kept = new Uint8Array(source.length).fill(1);
  const columns = needs
    .filter((entry) => source.kind(entry.column) !== "category")
    .map((entry) => ({ ...entry, values: source.numbers(entry.column) }));
  const result = resultOf(source);
  const written = (name: string, row: number): boolean => {
    const at = result?.columns.findIndex((column) => column.name === name) ?? -1;
    const [column, data] = [result?.columns[at], result?.data[at]];
    return column && data && carriedAsDigits(column)
      ? digitsOf(valueAt(data, row)) !== undefined
      : false;
  };
  for (let row = 0; row < source.length; row++) {
    for (const { column, need, values } of columns) {
      const reason = unmet(values[row] ?? Number.NaN, need);
      if (reason === undefined) continue;
      kept[row] = 0;
      const large = reason === "missing" && written(column, row);
      issues.add(large ? "too-large" : reason, column, 1);
      break;
    }
  }
  return kept;
}

/** How many rows are flagged as drawn. */
export function countKept(kept: Uint8Array): number {
  let count = 0;
  for (const flag of kept) count += flag;
  return count;
}

/**
 * The rows of a table flagged as drawn, as a table of `fields` derived
 * from it: the source itself when every row is. Categories keep their
 * order, the empty group's key among them.
 */
export function keptRows(
  source: HercegTable,
  kept: Uint8Array,
  fields: readonly string[],
): HercegTable {
  const count = countKept(kept);
  if (count === source.length) return source;
  const rows: number[] = [];
  for (let row = 0; row < source.length; row++) if (kept[row]) rows.push(row);
  return rowsOf(source, rows, fields);
}

/**
 * Some rows of a table, in the order given, as a table of `fields` derived
 * from it. Categories keep their dictionary's order, the empty group's
 * key among them, less the values none of the rows hold. `added` are
 * columns of the drawing's own beside them, a value for each row (where
 * its bar ends, the line it is drawn on), under names no result's column
 * has, or one in place of a field's (where its numbers stand on an axis
 * they share with another's).
 */
export function rowsOf(
  source: HercegTable,
  rows: readonly number[],
  fields: readonly string[],
  added: Readonly<Record<string, ColumnInput>> = {},
): HercegTable {
  return tableOf({ ...columnsOf(source, rows, fields), ...added }, source, rows);
}

/**
 * A table of a drawing's own columns, each of its rows drawn from one of
 * the source's (`rows`; every row in its order when left out), or from none
 * (undefined) where the chart filled it in. A click on a row then knows
 * which row of the result it is of (`originalRow`).
 */
export function tableOf(
  columns: Readonly<Record<string, ColumnInput>>,
  source: HercegTable,
  rows?: readonly (number | undefined)[],
): HercegTable {
  const made = table(columns, { origin: source });
  positions.set(
    made,
    Array.from({ length: made.length }, (_, row) => {
      const own = rows === undefined ? row : rows[row];
      return own === undefined ? NO_ROW : originalRow(source, own);
    }),
  );
  return made;
}

/** The position of a row a chart filled in. */
const NO_ROW = -1;

// A projection can discard every column distinguishing two rows. Retain
// the positions separately so even a projection of a projection is lossless.
const positions = new WeakMap<HercegTable, readonly number[]>();

/** Whether a table is a projection with recorded row positions. */
export function hasOriginalRows(table: HercegTable): boolean {
  return positions.has(table);
}

/** A row's position before filtering and sorting with `rowsOf`; below zero for one the chart filled in. */
export function originalRow(table: HercegTable, row: number): number {
  return positions.get(table)?.[row] ?? row;
}

/** The columns `fields` of some rows of a table, in the order given (see `rowsOf`). */
export function columnsOf(
  source: HercegTable,
  rows: readonly number[],
  fields: readonly string[],
): Record<string, ColumnInput> {
  const columns = recordByName<ColumnInput>();
  for (const name of new Set(fields)) {
    const kind = source.kind(name);
    if (kind === "category") {
      const { codes, dictionary } = source.categories(name);
      // The dictionary keeps the values the rows kept hold, in its order.
      const used = new Set(rows.map((row) => codes[row] ?? -1));
      const recode = new Map<number, number>();
      const kept: string[] = [];
      dictionary.forEach((label, code) => {
        if (!used.has(code)) return;
        recode.set(code, kept.length);
        kept.push(label);
      });
      columns[name] = encodedCategory(
        Int32Array.from(rows, (row) => recode.get(codes[row] ?? -1) ?? -1),
        kept,
      );
    } else {
      const values = source.numbers(name);
      const out = Float64Array.from(rows, (row) => values[row] ?? Number.NaN);
      columns[name] = kind === "time" ? time(out) : out;
    }
  }
  return columns;
}

/**
 * Leaves out each row flagged as drawn whose values of `fields` a later
 * drawn row repeats, as Herceg keeps the last row of a place (a radar's
 * spoke and shape, a heatmap's cell), and counts them as repeated by
 * `column`, saying the place is of `fields`.
 */
export function leaveOutRepeated(
  source: HercegTable,
  fields: readonly string[],
  kept: Uint8Array,
  issues: IssueList,
  column: string,
): void {
  const last = new Map<string, number>();
  let repeated = 0;
  for (let row = 0; row < source.length; row++) {
    if (!kept[row]) continue;
    const place = JSON.stringify(fields.map((field) => source.value(field, row)));
    const before = last.get(place);
    if (before !== undefined) {
      kept[before] = 0;
      repeated++;
    }
    last.set(place, row);
  }
  issues.add("repeated", column, repeated, { place: fields });
}

/** The issue of a tile or dial showing one row of several: the others are not shown. */
export function beyondFirst(issues: IssueList, column: string, rowCount: number): void {
  issues.add("beyond-first", column, rowCount - 1);
}
