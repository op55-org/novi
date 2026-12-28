import { compareDigits, sumDigits } from "../../exact.ts";
import { EMPTY } from "../../table.ts";

/** The groups of a hierarchy, each with those inside it, and which of them there is room for. */

/** A group: its name in the one around it, and what it holds. */
export interface Branch {
  key: string;
  /** Levels under the group of all rows. */
  depth: number;
  /** Every row under it. */
  rows: number[];
  /** What its rows add up to, in digits, and the double nearest that. */
  total: string;
  near: number;
  /** The groups inside it, by their names. */
  children: Map<string, Branch>;
  /** The group it lies in; none for the one of all. */
  parent: Branch | undefined;
}

/** Largest first. Doubles tell most groups apart, in their digits' order, and far sooner. */
export const larger = (a: Branch, b: Branch): number =>
  b.near - a.near || compareDigits(b.total, a.total);

/**
 * The hierarchy of rows as the group of all of them, `keysOf` giving each
 * row's group at every level, and `sum` what the rows of an innermost one
 * add up to. Groups are in the order rows first hold them, the empty
 * one last, or the largest first.
 */
export function branchesOf(
  rows: readonly number[],
  keysOf: (row: number) => readonly string[],
  sum: (rows: readonly number[]) => string,
  order: "input" | "value",
): Branch {
  const make = (key: string, parent?: Branch): Branch => ({
    key,
    depth: parent === undefined ? 0 : parent.depth + 1,
    rows: [],
    total: "0",
    near: 0,
    children: new Map(),
    parent,
  });
  const all = make("");
  for (const row of rows) {
    let branch = all;
    branch.rows.push(row);
    for (const key of keysOf(row)) {
      const inside = branch.children.get(key) ?? make(key, branch);
      branch.children.set(key, inside);
      inside.rows.push(row);
      branch = inside;
    }
  }
  // Each comes after the group around it.
  for (const branch of walk(all).reverse()) {
    const inside = [...branch.children.values()].sort(
      (a, b) =>
        (order === "value" ? larger(a, b) : 0) || Number(a.key === EMPTY) - Number(b.key === EMPTY),
    );
    branch.children = new Map(inside.map((child) => [child.key, child]));
    branch.total = inside.length === 0 ? sum(branch.rows) : sumDigits(inside.map((b) => b.total));
    branch.near = Number(branch.total);
  }
  return all;
}

/**
 * Leaves in the drawing the largest groups there is room for, and returns
 * how many rows are of the others, which the groups around them still add
 * up. `most` is the rows there are, a row being a group with none drawn
 * inside it. The largest of all are drawn, whichever their level (of those
 * alike, the ones that come first); but outermost ones come first for half
 * the rows, since one left out there is not to be found in any other.
 */
export function foldSmallest(root: Branch, most: number): number {
  // No group is larger than the one around it, which comes before it here.
  const first = [...root.children.values()].sort(larger).slice(0, Math.ceil(most / 2));
  const drawn = new Set([root]);
  const around = new Set<Branch>();
  let rows = 1;
  for (const branch of [...first, ...walk(root).sort(larger)]) {
    const { parent } = branch;
    if (parent === undefined || drawn.has(branch)) continue;
    // The first group drawn inside another takes the row that one had.
    if (around.has(parent)) {
      if (rows === most) break;
      rows++;
    }
    around.add(parent);
    drawn.add(branch);
  }
  let folded = 0;
  for (const branch of drawn) {
    for (const [key, child] of branch.children) {
      if (drawn.has(child)) continue;
      folded += child.rows.length;
      branch.children.delete(key);
    }
  }
  return folded;
}

/** A group and all those inside it, each before its own. */
export function walk(root: Branch): Branch[] {
  return [root, ...[...root.children.values()].flatMap(walk)];
}
