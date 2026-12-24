import { compareDigits } from "../../exact.ts";
import { EMPTY } from "../../table.ts";

/** The groups of a hierarchy, each with those inside it, and where each stands in a drawing of them. */

/** A group: the keys that lead to it from the outermost level, and what it holds. */
export interface Branch {
  keys: readonly string[];
  /** Every row under it. */
  rows: number[];
  /** What its rows add up to, in digits. */
  total: string;
  children: Branch[];
  /** The group it lies in; none for the first drawn. */
  parent: Branch | undefined;
  /** Columns from the left. */
  depth: number;
  /** Rows of leaves from the top: a leaf's own, or the middle of its groups'. */
  place: number;
}

/**
 * The hierarchy of rows, `keysOf` giving each row's group at every level:
 * one group holding all where the outermost level has several. Groups are
 * in the order rows first hold them, the empty one last, or the largest
 * first.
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
    branch.total = sum(branch.rows);
    for (const child of branch.children) settle(child);
    branch.children.sort(
      (a, b) =>
        (order === "value" ? compareDigits(b.total, a.total) : 0) || isEmpty(a) - isEmpty(b),
    );
  };
  settle(all);
  const [only] = all.children;
  if (only === undefined || all.children.length > 1) return all;
  only.parent = undefined;
  return only;
}

/**
 * Takes the groups of the innermost level past the `most` largest out of
 * the drawing (of those alike, the ones that come first stay), and returns
 * how many rows they hold. The groups around them keep what they add up to.
 */
export function foldSmallest(root: Branch, levels: number, most: number): number {
  const inner = walk(root).filter((branch) => branch.keys.length === levels);
  if (inner.length <= most) return 0;
  const small = new Set(
    [...inner].sort((a, b) => compareDigits(b.total, a.total)).slice(most),
  );
  let rows = 0;
  for (const branch of small) {
    rows += branch.rows.length;
    if (branch.parent) {
      branch.parent.children = branch.parent.children.filter((child) => child !== branch);
    }
  }
  return rows;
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
    branch.place = first === undefined || last === undefined ? leaves++ : (first.place + last.place) / 2;
  };
  place(root, 0);
  return { leaves, columns };
}
