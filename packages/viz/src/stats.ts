import { type ColumnData, type ResultSet, valueAt } from "@novi/core";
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
          : columnStats(data, result.rowCount);
  });
  return {
    rowCount: result.rowCount,
    truncated: result.truncated,
    uniqueGroups: uniqueGroups(result),
    columns,
  };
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

function columnStats(data: ColumnData, rowCount: number): ColumnStats {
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
