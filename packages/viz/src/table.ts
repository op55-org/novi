import type { ColumnData, ResultColumn, ResultSet } from "@novi/core";
import { type ColumnInput, encodedCategory, type Schema, type Table, table, time } from "herceg";
import type { FieldRule, ValueMapping } from "herceg/fields";
import { carriedAsDigits, exactColumn } from "./exact.ts";
import { recordByName } from "./records.ts";

/**
 * A result as a Herceg table: one field per result column, named by the
 * column's name, made once per run and shared by every chart and grid that
 * draws the result.
 *
 * | Encoding | Field |
 * | --- | --- |
 * | `f64` | A number field over a `Float64Array`; missing values are NaN. |
 * | `epoch-ms` | A time field; missing values are NaN. |
 * | `dict` | A category field over the codes and dictionary as they are. |
 * | `string` | A category field, labels in order of first appearance; numbers carried as digits, a number field at doubles in their exact order (`exactColumn`). |
 * | `bool` | A category field of `"true"` and `"false"` (`fieldRules` writes them "Yes" and "No"). |
 *
 * Two tables are made of a result. `toHercegTable` keeps a missing text or
 * boolean value missing, as grids and pivots show it. `chartTable` gives it
 * the key `EMPTY` instead: Herceg leaves a missing category out of a
 * category scale, so a grouping's rows with no value would vanish from a
 * chart, while as a value of its own they are a group drawn like any other.
 * A chart's table holds each text as its key (`chartKey`), so no text reads
 * as a key of Novi's own.
 */
export type HercegTable = Table<Schema>;

/** The labels a boolean column's values take in its Herceg field. */
export const TRUE_LABEL = "true";
export const FALSE_LABEL = "false";

/**
 * The character the keys of Novi's own in a chart's table begin with, once:
 * one of Unicode's private use area. The keys are the empty group's
 * (`EMPTY`), a pie's "Other", and a Sankey diagram's empty end.
 */
export const MARK = "\uE000";

/**
 * The key of the empty group in a chart's table: the value a text or
 * boolean column takes where the result has none. Field rules write it
 * "(empty)" (or the column's missing text), colors give it a neutral
 * color, and a click on it reports a missing value. No text a database
 * returns is held as it (`chartKey`): a real "(empty)", and a real text
 * of these very characters, stay groups of their own.
 */
export const EMPTY = `${MARK}(empty)`;

/**
 * Names the columns a drawing adds to a table beside the result's (where a
 * bar ends, a sum written): each begins with as many `MARK`s as no column of
 * the result does, since SQL gives a column any name.
 */
export function ownFields({ columns }: Pick<ResultSet, "columns">): (name: string) => string {
  let mark = MARK;
  while (columns.some(({ name }) => name.startsWith(mark))) mark += MARK;
  return (name) => mark + name;
}

/**
 * A text as a chart's table holds it: one that begins with `MARK` takes
 * one more, so it reads as no key of Novi's own (which begin with one) and
 * as no other text. Only drawing tables and their displays use this key.
 */
export const chartKey = (text: string): string => (text.startsWith(MARK) ? MARK + text : text);

/** The text a key of a chart's table stands for: `chartKey` undone; a key of Novi's own as it is. */
export const keyText = (key: string): string =>
  key.startsWith(MARK + MARK) ? key.slice(MARK.length) : key;

/**
 * Whether a category value is the empty group's key: `EMPTY`, or a key a
 * chart made from it to keep two empty groups apart (a Sankey diagram's
 * empty source and empty target), which begins with it.
 */
export const isEmptyKey = (value: unknown): boolean =>
  typeof value === "string" && value.startsWith(EMPTY);

/** Show embedded NULs even in a DOM label. Escape literal control pictures distinctly. */
export function visibleKey(text: string): string {
  return text.replace(/[␀␛]/g, "␛$&").replaceAll("\0", "␀");
}

/** Undo the remote grid's label for a sort, a group path or a click. */
export function rawKey<T>(value: T): T | string {
  return typeof value === "string"
    ? value.replace(/␛[␛␀]|␀/g, (part) => (part === "␀" ? "\0" : part.slice(1)))
    : value;
}

/**
 * The rules that write each text a chart's table holds as another key
 * (`chartKey`) as the text itself: a value mapping per such key, after the
 * column's own mappings (a later rule's mappings replace earlier ones
 * whole). The chart's missing rule has translated the authored mappings.
 */
export function keyRules(
  result: ResultSet,
  rules: readonly FieldRule[],
  grid = false,
): FieldRule[] {
  const out: FieldRule[] = [];
  result.columns.forEach((column, index) => {
    if (column.encoding !== "string" && column.encoding !== "dict") return;
    const data = result.data[index];
    const key = grid ? (value: string) => value : chartKey;
    const texts = new Set<string>();
    const each = Array.isArray(data) ? data : (data?.dictionary ?? []);
    for (const value of each) {
      if (typeof value === "string" && (key(value) !== value || /[\0␀␛]/.test(value)))
        texts.add(value);
    }
    if (texts.size === 0) return;
    let own: readonly ValueMapping[] = [];
    for (const rule of rules) {
      if (rule.match !== column.name || rule.mappings === undefined) continue;
      own = rule.mappings === false ? [] : rule.mappings;
    }
    const keyed = [...texts].map(
      (text): ValueMapping => ({ value: key(text), text: visibleKey(text) }),
    );
    out.push({ match: column.name, mappings: [...own, ...keyed] });
  });
  return out;
}

interface Cached {
  /** The result the tables were made from: a run id read again with other data makes others. */
  result: WeakRef<ResultSet>;
  table?: WeakRef<HercegTable> | undefined;
  chart?: WeakRef<HercegTable> | undefined;
}

// Tables by run id. Held weakly: a table lives while something draws it,
// and is made again when asked for after it was collected.
const cache = new Map<string, Cached>();
const PRUNE_AT = 64;

/**
 * The result's Herceg table, missing values kept missing: what grids and
 * pivots show. Made once per run id (and per result object: the same run
 * id read again is the same table only for the same result).
 */
export function toHercegTable(result: ResultSet): HercegTable {
  return cached(result, "table", () => makeTable(result, false));
}

/**
 * The result's Herceg table for charts (`BuildInput.table`): as
 * `toHercegTable`, with a missing text or boolean value as the key `EMPTY`,
 * so a grouping's rows with no value are a group of their own. Made once
 * per run id, as `toHercegTable` is.
 */
export function chartTable(result: ResultSet): HercegTable {
  return cached(result, "chart", () => makeTable(result, true));
}

function cached(result: ResultSet, kind: "table" | "chart", make: () => HercegTable): HercegTable {
  let entry = cache.get(result.runId);
  if (entry !== undefined && entry.result.deref() !== result) entry = undefined;
  const held = entry?.[kind]?.deref();
  if (held !== undefined) return held;
  const made = make();
  if (entry === undefined) {
    if (cache.size >= PRUNE_AT) prune();
    entry = { result: new WeakRef(result) };
    cache.set(result.runId, entry);
  }
  entry[kind] = new WeakRef(made);
  return made;
}

function prune(): void {
  for (const [runId, entry] of cache) {
    if (
      entry.result.deref() === undefined ||
      (entry.table?.deref() === undefined && entry.chart?.deref() === undefined)
    ) {
      cache.delete(runId);
    }
  }
  // Still full: forget the oldest half; they are made again if asked for.
  if (cache.size >= PRUNE_AT) {
    let drop = cache.size / 2;
    for (const runId of cache.keys()) {
      if (drop-- <= 0) break;
      cache.delete(runId);
    }
  }
}

const results = new WeakMap<HercegTable, ResultSet>();

/** The unprojected result behind a chart or grid table, including its original digits. */
export function resultOf(source: HercegTable): ResultSet | undefined {
  return results.get(source);
}

function makeTable(result: ResultSet, empty: boolean): HercegTable {
  const columns = recordByName<ColumnInput>();
  result.columns.forEach((column, index) => {
    columns[column.name] = fieldOf(column, result.data[index], result.rowCount, empty);
  });
  const source = table(columns);
  results.set(source, result);
  return source;
}

/**
 * One result column as a Herceg column input. With `empty` (a chart's
 * table), a text or boolean column's missing values take the key `EMPTY`,
 * last in its dictionary, so the empty group comes after the named ones,
 * and its texts are held as their keys (`chartKey`).
 */
export function fieldOf(
  column: Pick<ResultColumn, "encoding" | "name" | "baseType">,
  data: ColumnData | undefined,
  rowCount: number,
  empty = false,
): ColumnInput {
  if (carriedAsDigits(column)) return exactColumn(data, rowCount).values;
  switch (column.encoding) {
    case "f64":
      return numbers(data, rowCount);
    case "epoch-ms":
      return time(numbers(data, rowCount));
    case "dict": {
      if (data !== undefined && !Array.isArray(data)) {
        const codes = new Int32Array(rowCount);
        let missing = false;
        for (let row = 0; row < rowCount; row++) {
          const code = data.codes[row] ?? -1;
          const known = code >= 0 && code < data.dictionary.length;
          codes[row] = known ? code : -1;
          if (!known) missing = true;
        }
        const dictionary = empty ? data.dictionary.map(chartKey) : data.dictionary;
        if (empty && missing) return withEmpty(codes, [...dictionary]);
        return encodedCategory(codes, dictionary);
      }
      return labels(data, rowCount, empty);
    }
    case "string":
      return labels(data, rowCount, empty);
    case "bool":
      return labels(data, rowCount, empty);
  }
}

/** Codes with their missing ones (-1) given the key `EMPTY`, added last to the dictionary. */
function withEmpty(codes: Int32Array, dictionary: string[]): ColumnInput {
  const code = dictionary.length;
  dictionary.push(EMPTY);
  for (let row = 0; row < codes.length; row++) if (codes[row] === -1) codes[row] = code;
  return encodedCategory(codes, dictionary);
}

function numbers(data: ColumnData | undefined, rowCount: number): Float64Array {
  const out = new Float64Array(rowCount);
  for (let row = 0; row < rowCount; row++) {
    const value = Array.isArray(data) ? data[row] : undefined;
    out[row] = typeof value === "number" ? value : Number.NaN;
  }
  return out;
}

/**
 * Text and booleans as category labels, with an empty dictionary when there
 * are no rows (Herceg reads an empty array as a number column). With
 * `empty`, missing values take the key `EMPTY`, and texts their keys.
 */
function labels(data: ColumnData | undefined, rowCount: number, empty: boolean): ColumnInput {
  const dictionary: string[] = [];
  const index = new Map<string, number>();
  const codes = new Int32Array(rowCount);
  let missing = false;
  for (let row = 0; row < rowCount; row++) {
    const value = Array.isArray(data) ? data[row] : undefined;
    const label =
      typeof value === "string"
        ? empty
          ? chartKey(value)
          : value
        : typeof value === "boolean"
          ? value
            ? TRUE_LABEL
            : FALSE_LABEL
          : typeof value === "number"
            ? String(value)
            : null;
    if (label === null) {
      codes[row] = -1;
      missing = true;
      continue;
    }
    let code = index.get(label);
    if (code === undefined) {
      code = dictionary.length;
      dictionary.push(label);
      index.set(label, code);
    }
    codes[row] = code;
  }
  if (empty && missing) return withEmpty(codes, dictionary);
  return encodedCategory(codes, dictionary);
}
