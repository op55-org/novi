import type { ResultSet } from "@novi/core";
import type { MarkInfo } from "../src/index.ts";
import { originalRow } from "../src/issues.ts";
import type { HercegTable } from "../src/table.ts";
import { fieldOf, type Spec } from "./accounting.ts";
import type { DrawingRead } from "./drawn.ts";
import { amountIn } from "./numbers.ts";
import { type DataMark, keyOf, type Naming, rowValue } from "./placed.ts";
import { NONE, resultKey, tableKey } from "./prepared.ts";

/**
 * Groups of a hierarchy drawn as points: each point stands for the rows of
 * the result that share its values of the first of the groupings the mark
 * declares, outermost first (`MarkInfo.dimensions`). The suite works out
 * the groups of every level from the result, and holds the rows handed to
 * Herceg to them: every row there once, with its own amount, its path whole
 * but for the groups the drawing says it folds into the one around them.
 */

/** Whether a mark draws groups of rows as points. */
export const isBranching = (spec: Spec): boolean => spec.type === "tree";

interface Marked {
  spec: Spec;
  table: HercegTable;
  info: MarkInfo;
}

/** Whether a row is drawn at all: its measure, where one is added up, zero or more. */
const counts = (result: ResultSet, measure: string | undefined, row: number): boolean => {
  if (measure === undefined) return true;
  const value = rowValue(result, measure, row);
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
};

const pathKey = (keys: readonly string[]) => JSON.stringify(keys);

/** The groups of a result, by the values that lead to each: every level's, and the one of all rows. */
function groupsOf(result: ResultSet, { info }: Marked): Map<string, number[]> {
  const groups = new Map<string, number[]>([[pathKey([]), []]]);
  for (let row = 0; row < result.rowCount; row++) {
    if (!counts(result, info.measures[0], row)) continue;
    const keys: string[] = [];
    groups.get(pathKey(keys))?.push(row);
    for (const name of info.dimensions) {
      keys.push(resultKey(rowValue(result, name, row)));
      const key = pathKey(keys);
      const rows = groups.get(key) ?? [];
      rows.push(row);
      groups.set(key, rows);
    }
  }
  return groups;
}

/** The values that lead to the group each row of the table ends in: its levels' down to where it holds none. */
function pathsOf({ table, info }: Marked): string[][] {
  return Array.from({ length: table.length }, (_, row) => {
    const keys: string[] = [];
    for (const name of info.dimensions) {
      if ((table.categories(name).codes[row] ?? -1) < 0) break;
      keys.push(tableKey(table, name, row));
    }
    return keys;
  });
}

/** The groups drawn: those the rows' paths lead through, and the one of all where no other holds every row. */
function drawnOf(mark: Marked): string[][] {
  const paths = pathsOf(mark);
  const drawn = new Map<string, string[]>();
  for (const keys of paths)
    for (let depth = 1; depth <= keys.length; depth++)
      drawn.set(pathKey(keys.slice(0, depth)), keys.slice(0, depth));
  const outermost = new Set(paths.map((keys) => pathKey(keys.slice(0, 1))));
  return [...(outermost.size > 1 ? [[]] : []), ...drawn.values()];
}

/** Faults of the rows a drawing of groups hands Herceg, against the result's. */
export function branchFaults(mark: Marked, result: ResultSet, folded: number): string[] {
  const { spec, table, info } = mark;
  const id = String(spec.id);
  const [measure] = info.measures;
  const faults: string[] = [];
  const paths = pathsOf(mark);
  const drawn = new Set(drawnOf(mark).map(pathKey));
  const size = fieldOf(spec, "value");
  const seen = new Set<number>();
  let wrong = 0;
  let first: string | undefined;
  let short = 0;
  let apart = 0;
  paths.forEach((keys, at) => {
    const row = originalRow(table, at);
    const full = info.dimensions.map((name) => resultKey(rowValue(result, name, row)));
    const amount = measure === undefined ? undefined : rowValue(result, measure, row);
    const own = size === undefined ? undefined : table.numbers(size)[at];
    if (
      seen.has(row) ||
      !counts(result, measure, row) ||
      pathKey(full.slice(0, keys.length)) !== pathKey(keys) ||
      // A zero may be the least there is: it adds to no sum.
      (own !== amount && !(amount === 0 && own === Number.MIN_VALUE))
    ) {
      wrong++;
      first ??= `${keys.join(" / ") || "all"}, of ${own} for ${amount}`;
    }
    seen.add(row);
    if (keys.length === full.length) return;
    short++;
    // A group is drawn with every row of it, or not at all.
    if (drawn.has(pathKey(full.slice(0, keys.length + 1)))) apart++;
  });
  if (wrong > 0)
    faults.push(`${id} hands Herceg ${wrong} rows the result does not hold (${first})`);
  const lost = (groupsOf(result, mark).get(pathKey([])) ?? []).filter((row) => !seen.has(row));
  if (lost.length > 0) faults.push(`${id} leaves out ${lost.length} rows and says nothing of them`);
  if (apart > 0) faults.push(`${id} draws a group without ${apart} of its rows`);
  if (short !== folded)
    faults.push(`${id} draws ${short} rows in no group of their own; its issues say ${folded}`);
  return faults;
}

/** Faults of the points drawn: one for each group, one of nothing too. */
export function branchDrawingFaults(read: DrawingRead, mark: DataMark): string[] {
  const groups = drawnOf(mark).length;
  return read.glyphs.length === groups
    ? []
    : [`${read.glyphs.length} points are drawn for ${groups} groups`];
}

/**
 * What the points say in their tooltips: their amount, under the measure's
 * name or "Rows", headed by the names that lead to them ("Total" for the
 * group of all).
 */
export function branchRows(
  mark: Marked,
  result: ResultSet,
  naming: Naming,
): { label: string; value: string; place: string }[] {
  const [measure] = mark.info.measures;
  const groups = groupsOf(result, mark);
  return drawnOf(mark).map((keys) => {
    const rows = groups.get(pathKey(keys)) ?? [];
    return {
      label: measure === undefined ? "Rows" : naming.measure(measure, false),
      value:
        measure === undefined
          ? rows.length.toLocaleString("en-US")
          : naming.amount(measure, amountIn(result, measure, rows)),
      place:
        keys.length === 0
          ? "Total"
          : keys
              .map((key, level) =>
                naming.value(
                  mark.info.dimensions[level] ?? "",
                  keyOf(key === NONE ? null : key),
                  level === 0,
                ),
              )
              .join(" / "),
    };
  });
}
