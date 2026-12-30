import {
  type ColumnData,
  type ResultColumn,
  type ResultSet,
  typeFamily,
  valueAt,
} from "@novi/core";
import { carriedAsDigits, exactColumn } from "./exact.ts";
import { ownValue, recordByName } from "./records.ts";

/** Distinct values are counted up to this many; past it a column is "many-valued". */
export const DISTINCT_CAP = 1000;

/** What is known of one column's values. */
export interface ColumnStats {
  /** Distinct values other than missing, counted up to `DISTINCT_CAP`. */
  distinct: number;
  /** Whether there are more distinct values than `distinct` says. */
  distinctCapped: boolean;
  /**
   * Whether no two rows hold the same value (missing ones hold none), known
   * however many rows there are: never "no" because `distinct` stopped
   * counting. Past the cap it is found when first asked for, by reading the
   * column until two rows agree, since only a column a chart draws along is
   * asked about.
   */
  readonly unique: boolean;
  /** The share of rows whose value is missing, from 0 to 1. */
  missing: number;
  /**
   * The smallest and largest value: numbers and times (epoch milliseconds)
   * as numbers, text in code point order, booleans as `false` before
   * `true`; null when every value is missing.
   */
  min: number | string | boolean | null;
  max: number | string | boolean | null;
  /** Set when one of its numbers has a fraction, whatever type the column is declared. */
  fractions?: true | undefined;
  /** Set when one of its times is within a minute, not the start of one. */
  withinMinutes?: true | undefined;
}

/** What suitability and settings read of a result, so they need not read its rows. */
export interface ResultStats {
  rowCount: number;
  /** Whether a row or size limit cut the result short. */
  truncated: boolean;
  /**
   * Whether no two rows hold the same values of every grouping (dimension
   * column): each row a place of its own once every grouping is drawn
   * apart. True for a result with no groupings and one row or none.
   * Statistics made without rows (from a question's columns alone) leave
   * it out: it is then taken to hold, as it does for a grouped query.
   */
  uniqueGroups?: boolean | undefined;
  /**
   * In a result of two groupings, by the name of each that holds just two
   * values: the numbers some value of the other grouping has at both of
   * them (a team's sales in either year), by name. A grouping with none is
   * left out: it has nothing to compare. Statistics made without rows leave
   * it all out: there may be some.
   */
  pairs?: Readonly<Record<string, readonly string[]>> | undefined;
  /**
   * In a result of one grouping, by the name of each number: the others that
   * some row with a place holds beside it (a team's sales this year beside
   * last year's). Statistics made without rows leave it all out.
   */
  together?: Readonly<Record<string, readonly string[]>> | undefined;
  /** By column name. */
  columns: Readonly<Record<string, ColumnStats>>;
}

/** The statistics of a result: one pass over each column. */
export function resultStats(result: ResultSet): ResultStats {
  const columns = recordByName<ColumnStats>();
  result.columns.forEach((column, index) => {
    const data = result.data[index];
    columns[column.name] =
      data === undefined
        ? emptyStats(result.rowCount)
        : carriedAsDigits(column)
          ? // Numbers carried as digits, at the doubles a drawing places them at.
            columnStats(Array.from(exactColumn(data, result.rowCount).values), result.rowCount)
          : columnStats(data, result.rowCount, typeFamily(column.baseType) === "temporal");
  });
  return {
    rowCount: result.rowCount,
    truncated: result.truncated,
    uniqueGroups: uniqueGroups(result),
    pairs: pairs(result, columns),
    together: together(result),
    columns,
  };
}

/** A result's columns with their data. */
const heldBy = (result: ResultSet) =>
  result.columns.flatMap((column, index) => {
    const data = result.data[index];
    return data === undefined ? [] : [{ column, data }];
  });

const isNumberHeld = (column: ResultColumn): boolean =>
  column.role === "measure" && typeFamily(column.baseType) === "number";

/** Whether a value stands nowhere: a missing one, or a number that is none or endless. */
const none = (value: unknown): boolean =>
  value === null || (typeof value === "number" && !Number.isFinite(value));

/** Rows with no name share the empty name's place; those with no time or number have none. */
const hasEmptyPlace = (column: ResultColumn): boolean =>
  !["number", "temporal"].includes(typeFamily(column.baseType));

/** The numbers some row holds beside each (`ResultStats.together`). */
function together(result: ResultSet): Record<string, string[]> {
  const found = recordByName<string[]>();
  const held = heldBy(result);
  const [name, second] = held.filter(({ column }) => column.role === "dimension");
  if (name === undefined || second !== undefined) return found;
  const placed = hasEmptyPlace(name.column);
  const numbers = held.filter(({ column }) => isNumberHeld(column));
  if (numbers.length < 2) return found;
  // Which rows hold each number, read once however many pairs of them there are.
  const rows = numbers.map(({ data }) =>
    Uint8Array.from({ length: result.rowCount }, (_, row) =>
      none(valueAt(data, row)) || (!placed && none(valueAt(name.data, row))) ? 0 : 1,
    ),
  );
  for (const [index, { column }] of numbers.entries()) {
    const own = rows[index];
    found[column.name] = numbers.flatMap((other, at) =>
      at !== index && own?.some((held, row) => held === 1 && rows[at]?.[row] === 1)
        ? [other.column.name]
        : [],
    );
  }
  return found;
}

/** The numbers each grouping of two values has a pair of (`ResultStats.pairs`). */
function pairs(
  result: ResultSet,
  stats: Readonly<Record<string, ColumnStats>>,
): Record<string, string[]> {
  const found = recordByName<string[]>();
  const held = heldBy(result);
  const groupings = held.filter(({ column }) => column.role === "dimension");
  if (groupings.length !== 2) return found;
  for (const split of groupings) {
    const own = ownValue(stats, split.column.name);
    if (own === undefined || own.distinctCapped || own.distinct !== 2) continue;
    const [other] = groupings.filter((grouping) => grouping !== split);
    if (other === undefined) continue;
    const placed = hasEmptyPlace(other.column);
    const numbers = held.filter(({ column, data }) => {
      if (!isNumberHeld(column)) return false;
      const sides = new Map<unknown, unknown>();
      for (let row = 0; row < result.rowCount; row++) {
        const [side, name] = [valueAt(split.data, row), valueAt(other.data, row)];
        if (none(side) || none(valueAt(data, row)) || (none(name) && !placed)) continue;
        if (!sides.has(name)) sides.set(name, side);
        else if (sides.get(name) !== side) return true;
      }
      return false;
    });
    if (numbers.length > 0) found[split.column.name] = numbers.map(({ column }) => column.name);
  }
  return found;
}

/** Whether no two rows share the values of every grouping. */
function uniqueGroups(result: ResultSet): boolean {
  const groupings = result.columns.flatMap((column, index) => {
    const data = result.data[index];
    return column.role === "dimension" && data !== undefined ? [data] : [];
  });
  if (groupings.length === 0) return result.rowCount <= 1;
  const seen = new Set<string>();
  for (let row = 0; row < result.rowCount; row++) {
    const key =
      groupings.length === 1
        ? String(valueAt(groupings[0] as ColumnData, row))
        : JSON.stringify(groupings.map((data) => valueAt(data, row)));
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function emptyStats(rowCount: number): ColumnStats {
  return {
    distinct: 0,
    distinctCapped: false,
    unique: true,
    missing: rowCount === 0 ? 0 : 1,
    min: null,
    max: null,
  };
}

const MINUTE = 60_000;

function columnStats(data: ColumnData, rowCount: number, times = false): ColumnStats {
  if (rowCount === 0) return emptyStats(0);
  if (!Array.isArray(data)) {
    // Dictionary codes: distinct codes, and the extremes of the labels used.
    const seen = new Set<number>();
    let missing = 0;
    for (let row = 0; row < rowCount; row++) {
      const code = data.codes[row] ?? -1;
      if (code < 0 || data.dictionary[code] === undefined) missing++;
      else seen.add(code);
    }
    let min: string | null = null;
    let max: string | null = null;
    for (const code of seen) {
      const label = data.dictionary[code] ?? "";
      if (min === null || label < min) min = label;
      if (max === null || label > max) max = label;
    }
    return {
      distinct: Math.min(seen.size, DISTINCT_CAP),
      distinctCapped: seen.size > DISTINCT_CAP,
      unique: seen.size + missing === rowCount,
      missing: missing / rowCount,
      min,
      max,
    };
  }
  const seen = new Set<unknown>();
  let capped = false;
  // Among the rows counted; past the cap, until it is asked for.
  let unique: boolean | undefined;
  let missing = 0;
  let min: number | string | boolean | null = null;
  let max: number | string | boolean | null = null;
  let fractions = false;
  let withinMinutes = false;
  for (let row = 0; row < rowCount; row++) {
    const value = data[row];
    if (value === null || value === undefined || Number.isNaN(value)) {
      missing++;
      continue;
    }
    if (!capped) {
      if (seen.has(value)) unique = false;
      seen.add(value);
      if (seen.size > DISTINCT_CAP) capped = true;
    }
    if (min === null || value < min) min = value;
    if (max === null || value > max) max = value;
    if (!fractions) fractions = Number.isFinite(value) && !Number.isInteger(value);
    if (times && !withinMinutes) withinMinutes = Number(value) % MINUTE !== 0;
  }
  return {
    distinct: Math.min(seen.size, DISTINCT_CAP),
    distinctCapped: capped,
    get unique() {
      unique ??= !capped || allDifferent(data, rowCount);
      return unique;
    },
    missing: missing / rowCount,
    min,
    max,
    ...(fractions ? { fractions: true as const } : {}),
    ...(withinMinutes ? { withinMinutes: true as const } : {}),
  };
}

/** Whether no two of a column's values are the same, missing ones aside. */
function allDifferent(data: readonly unknown[], rowCount: number): boolean {
  const seen = new Set<unknown>();
  for (let row = 0; row < rowCount; row++) {
    const value = data[row];
    if (value === null || value === undefined || Number.isNaN(value)) continue;
    if (seen.has(value)) return false;
    seen.add(value);
  }
  return true;
}

/** Whether each row holds a value of its own in a column: none missing, and no two the same. */
export function oneRowAValue(stats: ResultStats, name: string): boolean {
  const own = statsOf(stats, name);
  return own.unique && own.missing === 0;
}

/** A column's statistics, or those of a column with no values when the result lacks it. */
export function statsOf(stats: ResultStats, name: string): ColumnStats {
  return ownValue(stats.columns, name) ?? emptyStats(stats.rowCount);
}

/** Numbers are of one size while their largest amounts are within this factor of the next. */
const SIZE = 10;

/**
 * Numbers in groups of one size, the smallest first, by their largest
 * absolute values: those of a group can be read against one axis, where
 * smaller ones would disappear. Undefined where one has no amount to go by.
 */
export function bySize(names: readonly string[], stats: ResultStats): string[][] | undefined {
  const amount = (value: ColumnStats["min"]) => (typeof value === "number" ? Math.abs(value) : 0);
  const peaks = names
    .map((name) => {
      const { min, max } = statsOf(stats, name);
      return { name, peak: Math.max(amount(min), amount(max)) };
    })
    .sort((a, b) => a.peak - b.peak);
  const groups: string[][] = [];
  let previous = 0;
  for (const { name, peak } of peaks) {
    if (!(peak > 0)) return undefined;
    if (previous === 0 || peak / previous >= SIZE) groups.push([]);
    groups.at(-1)?.push(name);
    previous = peak;
  }
  return groups;
}
