import type { ResultSet } from "@novi/core";
import type { MarkInfo } from "../src/index.ts";
import type { HercegTable } from "../src/table.ts";
import { fieldOf, type Spec } from "./accounting.ts";
import type { DrawingRead } from "./drawn.ts";
import { amountIn } from "./numbers.ts";
import { type DataMark, keyOf, type Naming, rowValue } from "./placed.ts";
import { NONE, resultKey, tableKey } from "./prepared.ts";

/**
 * Groups of a hierarchy drawn as points: each point stands for the rows of
 * the result (`MarkInfo.members`) that share its values of the first of
 * the groupings it declares, outermost first (`MarkInfo.dimensions`), and
 * is as large as their number or their measure adds up to. The suite works
 * out the groups of every level from the result, and holds the points to
 * them: every group there once, but for those whose rows the drawing says
 * it folds into the group around them; each on the column of its level, no two in one place, and each
 * group amid those inside it.
 */

/** Whether a mark draws groups of rows as points. */
export const isBranching = (spec: Spec, info: MarkInfo): boolean =>
  spec.type === "point" && info.members !== undefined;

/** Whether a group is of the innermost level: its row holds a value of every grouping. */
export const isInnermost = ({ table, dimensions }: MarkInfo, row: number): boolean =>
  dimensions.every((name) => (table.categories(name).codes[row] ?? -1) >= 0);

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

/** The values that lead to each point's group: its levels' down to where the table holds none. */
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

/** Faults of the groups a drawing of them hands Herceg, against the result's. */
export function branchFaults(mark: Marked, result: ResultSet, folded: number): string[] {
  const { spec, table, info } = mark;
  const id = String(spec.id);
  const size = fieldOf(spec, "size");
  const x = fieldOf(spec, "x");
  const y = fieldOf(spec, "y");
  if (size === undefined || x === undefined || y === undefined) {
    return [`${id} draws groups with no place or size`];
  }
  const groups = groupsOf(result, mark);
  const paths = pathsOf(mark);
  const [measure] = info.measures;
  const faults: string[] = [];
  const seen = new Set<string>();
  let wrong = 0;
  let first: string | undefined;
  paths.forEach((keys, row) => {
    const key = pathKey(keys);
    const rows = groups.get(key);
    const amount =
      rows === undefined
        ? Number.NaN
        : measure === undefined
          ? rows.length
          : Number(amountIn(result, measure, rows));
    const drawn = table.numbers(size)[row] ?? Number.NaN;
    if (
      rows === undefined ||
      seen.has(key) ||
      JSON.stringify(info.members?.[row]) !== JSON.stringify(rows) ||
      !(Math.abs(drawn - amount) <= Math.abs(amount) * Number.EPSILON * Math.max(1, rows.length))
    ) {
      wrong++;
      first ??= `${keys.join(" / ") || "all"} drawn as ${drawn}, of rows that are ${amount}`;
    }
    seen.add(key);
  });
  if (wrong > 0)
    faults.push(`${id} hands Herceg ${wrong} rows the result does not hold (${first})`);
  // Every group is drawn; one group outermost is the whole, and needs none
  // around it. One may be folded into the drawn group around it, with all
  // inside it, where the drawing says so of as many rows.
  const outermost = [...groups.keys()].filter((key) => (JSON.parse(key) as string[]).length === 1);
  let hidden = 0;
  const missing = [...groups].filter(([key, rows]) => {
    const keys = JSON.parse(key) as string[];
    const around = pathKey(keys.slice(0, -1));
    const within = keys.length === 0 || seen.has(around);
    // Drawn, inside one that is or outermost of all.
    if (seen.has(key)) return !within && keys.length > 1;
    if (rows.length === 0) return false;
    if (keys.length === 0) return outermost.length > 1;
    if (within || keys.length === 1) hidden += rows.length;
    return false;
  });
  if (missing.length > 0)
    faults.push(`${id} leaves out the group around ${missing.length} (${missing[0]?.[0]})`);
  if (hidden !== folded) {
    faults.push(`${id} draws ${hidden} rows in no group of their own; its issues say ${folded}`);
  }
  // Placed: a column a level, no two in one place, each amid those inside it.
  const at = new Map(paths.map((keys, row) => [pathKey(keys), row]));
  const xs = table.numbers(x);
  const ys = table.numbers(y);
  const places = new Set<string>();
  const inside = new Map<number, number[]>();
  let astray = 0;
  paths.forEach((keys, row) => {
    const place = `${xs[row]} ${ys[row]}`;
    if (places.has(place)) astray++;
    places.add(place);
    if (keys.length === 0) return;
    const around = at.get(pathKey(keys.slice(0, -1)));
    if (around === undefined) return;
    if ((xs[row] ?? 0) - (xs[around] ?? 0) !== 1) astray++;
    inside.set(around, [...(inside.get(around) ?? []), ys[row] ?? 0]);
  });
  for (const [around, own] of inside) {
    const place = ys[around] ?? Number.NaN;
    if (!(place >= Math.min(...own) && place <= Math.max(...own))) astray++;
  }
  if (astray > 0) faults.push(`${id} draws ${astray} groups out of their places`);
  return faults;
}

/** Faults of the points drawn: one for each group with a size, in the places its table gives them. */
export function branchDrawingFaults(read: DrawingRead, mark: DataMark): string[] {
  const drawn = read.glyphs.filter((glyph) => glyph.symbol !== undefined).length + unread(read);
  return drawn === mark.table.length
    ? []
    : [`${drawn} points are drawn for ${mark.table.length} groups`];
}

const unread = (read: DrawingRead) =>
  read.glyphs.filter((glyph) => glyph.symbol === undefined).length;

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
  return pathsOf(mark).map((keys) => {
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
