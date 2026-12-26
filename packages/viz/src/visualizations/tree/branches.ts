import { compareDigits, sumDigits } from "../../exact.ts";
import { EMPTY } from "../../table.ts";

/** The groups of a hierarchy, each with those inside it, and where each stands in a drawing of them. */

/** A group: the keys that lead to it from the outermost level, and what it holds. */
export interface Branch {
  keys: readonly string[];
  /** Every row under it. */
  rows: number[];
  /** What its rows add up to, in digits, and the double nearest that. */
  total: string;
  near: number;
  children: Branch[];
  /** The group it lies in; none for the first drawn. */
  parent: Branch | undefined;
  /** Columns from the left. */
  depth: number;
  /** Rows of leaves from the top: a leaf's own, or the middle of its groups'. */
  place: number;
}

/** Largest first. Doubles tell most groups apart, in their digits' order, and far sooner. */
const larger = (a: Branch, b: Branch): number => b.near - a.near || compareDigits(b.total, a.total);

/**
 * The hierarchy of rows, `keysOf` giving each row's group at every level,
 * and `sum` what the rows of an innermost one add up to: one group holding
 * all where the outermost level has several. Groups are in the order rows
 * first hold them, the empty one last, or the largest first.
 */
export function branchesOf(
  rows: readonly number[],
  keysOf: (row: number) => readonly string[],
  sum: (rows: readonly number[]) => string,
  order: "input" | "value",
): Branch {
  const make = (keys: readonly string[], parent?: Branch): Branch => ({
    keys,
    rows: [],
    total: "0",
    near: 0,
    children: [],
    parent,
    depth: 0,
    place: 0,
  });
  const all = make([]);
  const within = new Map<Branch, Map<string, Branch>>();
  for (const row of rows) {
    let branch = all;
    branch.rows.push(row);
    for (const key of keysOf(row)) {
      let inside = within.get(branch);
      if (inside === undefined) {
        inside = new Map();
        within.set(branch, inside);
      }
      let next = inside.get(key);
      if (next === undefined) {
        next = make([...branch.keys, key], branch);
        inside.set(key, next);
        branch.children.push(next);
      }
      next.rows.push(row);
      branch = next;
    }
  }
  const isEmpty = (branch: Branch) => Number(branch.keys.at(-1) === EMPTY);
  const settle = (branch: Branch) => {
    for (const child of branch.children) settle(child);
    branch.total =
      branch.children.length === 0
        ? sum(branch.rows)
        : sumDigits(branch.children.map((child) => child.total));
    branch.near = Number(branch.total);
    branch.children.sort(
      (a, b) => (order === "value" ? larger(a, b) : 0) || isEmpty(a) - isEmpty(b),
    );
  };
  settle(all);
  const [only] = all.children;
  if (only === undefined || all.children.length > 1) return all;
  only.parent = undefined;
  return only;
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
  const largest = (some: readonly Branch[]) => [...some].sort(larger);
  // No group is larger than the one around it, which comes before it here.
  const first = largest(root.children).slice(0, Math.ceil(most / 2));
  const drawn = new Set([root]);
  const around = new Set<Branch>();
  let rows = 1;
  for (const branch of [...first, ...largest(walk(root))]) {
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
    const inside = branch.children.filter((child) => drawn.has(child));
    for (const child of branch.children) if (!drawn.has(child)) folded += child.rows.length;
    branch.children = inside;
  }
  return folded;
}

/** A group and all those inside it, each before its own. */
export function walk(root: Branch): Branch[] {
  return [root, ...root.children.flatMap(walk)];
}

/**
 * Places the groups: a column a level, and in it each group with none
 * inside it on a row of its own, every other in the middle of its first and
 * last, so no two branches cross. Returns how many rows and columns there are.
 */
export function placeBranches(root: Branch): { leaves: number; columns: number } {
  let leaves = 0;
  let columns = 0;
  const place = (branch: Branch, depth: number) => {
    branch.depth = depth;
    columns = Math.max(columns, depth + 1);
    for (const child of branch.children) place(child, depth + 1);
    const first = branch.children[0];
    const last = branch.children.at(-1);
    branch.place =
      first === undefined || last === undefined ? leaves++ : (first.place + last.place) / 2;
  };
  place(root, 0);
  return { leaves, columns };
}
