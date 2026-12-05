import { type ColumnInput, category, table } from "herceg";
import { family, isDimension, isMeasure, isNumber, type VizColumn } from "../columns.ts";
import { type ResultStats, statsOf } from "../stats.ts";
import type { HercegTable } from "../table.ts";

/**
 * What the part-of-whole charts share: pies, funnels, treemaps, and
 * sunbursts draw groupings of names sized by a measure that is never
 * negative.
 */

/** A grouping of names: text or booleans. */
export const isNameGrouping = (column: VizColumn): boolean =>
  isDimension(column) && (family(column) === "string" || family(column) === "boolean");

/** The first measure, else the first number. */
export function defaultMeasure(columns: readonly VizColumn[]): string | null {
  return (
    (columns.find(isMeasure) ?? columns.find((column) => isNumber(column) && !isDimension(column)))
      ?.name ?? null
  );
}

/** The groupings of names, fewest values first where `stats` says, up to `count`. */
export function nameGroupings(
  columns: readonly VizColumn[],
  stats: ResultStats,
  count: number,
): string[] {
  return columns
    .filter(isNameGrouping)
    .map((column, index) => ({
      name: column.name,
      index,
      distinct: statsOf(stats, column.name).distinct,
    }))
    .sort((a, b) => a.index - b.index)
    .slice(0, count)
    .map((entry) => entry.name);
}

/**
 * The rows a part-of-whole chart can draw: those whose measure is a number
 * of zero or more and whose groupings are present. Returns the source table
 * when every row qualifies, and how many were left out.
 */
export function drawableRows(
  source: HercegTable,
  groupings: readonly string[],
  measure: string,
): { table: HercegTable; left: number } {
  const values = source.numbers(measure);
  const keep: number[] = [];
  for (let row = 0; row < source.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (!(value >= 0) || !Number.isFinite(value)) continue;
    if (groupings.some((name) => source.value(name, row) === null)) continue;
    keep.push(row);
  }
  if (keep.length === source.length) return { table: source, left: 0 };
  const columns: Record<string, ColumnInput> = {};
  for (const name of groupings) {
    columns[name] = category(keep.map((row) => source.value(name, row) as string));
  }
  columns[measure] = new Float64Array(keep.map((row) => values[row] ?? 0));
  return { table: table(columns, { origin: source }), left: source.length - keep.length };
}

/** "3 rows with a negative or missing value are left out." */
export function leftOutNote(left: number): string[] {
  if (left === 0) return [];
  return [
    `${left} ${left === 1 ? "row" : "rows"} with a missing or negative value ${left === 1 ? "is" : "are"} left out.`,
  ];
}
