import { type Expr, walkExpr } from "@novi/core";
import { sameExpr } from "@novi/query";

/**
 * A row policy as the page edits it: conditions a row must all meet. Each
 * is shown, changed, and merged by itself.
 */

/** A policy's conditions: the parts of an `and`, or the one condition; none for no policy. */
export function conditionsOf(policy: Expr | undefined): Expr[] {
  if (policy === undefined) return [];
  if (policy.type === "call" && policy.fn === "and") return [...policy.args];
  return [policy];
}

/** The policy that holds these conditions; none for none. */
export function policyOf(conditions: readonly Expr[]): Expr | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { type: "call", fn: "and", args: [...conditions] };
}

/** What puts conditions together: a condition made of others is not one of a plain list. */
const JOINS: ReadonlySet<string> = new Set(["and", "or", "not"]);

/** Whether a policy is a plain list of conditions, none made of others. */
export function isPlainList(policy: Expr | undefined): boolean {
  return conditionsOf(policy).every((each) => each.type !== "call" || !JOINS.has(each.fn));
}

/** Whether every row of a policy (all rows, for none) is a row of another, as their conditions tell. */
export function limitsAsMuch(policy: Expr | undefined, other: Expr | undefined): boolean {
  const conditions = conditionsOf(policy);
  return conditionsOf(other).every((each) => conditions.some((own) => sameExpr(own, each)));
}

/** What became of the conditions of `base` in `next`. */
export interface ConditionChanges {
  /** By their place in `base`: what each changed one became; undefined for one removed. */
  changed: ReadonlyMap<number, Expr | undefined>;
  added: readonly Expr[];
}

const columnsOf = (condition: Expr): string => {
  const names = new Set<string>();
  walkExpr(condition, (expr) => {
    if (expr.type === "column") names.add(expr.name);
  });
  return JSON.stringify([...names].sort());
};

/**
 * Tells conditions changed from ones removed and added: a condition that is
 * gone became the new one on the same columns, or else the new one that
 * stands where it stood.
 */
export function conditionChanges(base: readonly Expr[], next: readonly Expr[]): ConditionChanges {
  const isIn = (list: readonly Expr[], one: Expr) => list.some((each) => sameExpr(each, one));
  const gone = base.flatMap((each, at) => (isIn(next, each) ? [] : [at]));
  const fresh = new Set(next.flatMap((each, at) => (isIn(base, each) ? [] : [at])));
  const changed = new Map<number, Expr | undefined>(gone.map((at) => [at, undefined]));
  const pair = (from: number, to: number | undefined) => {
    if (to === undefined || !fresh.delete(to)) return;
    changed.set(from, next[to]);
  };
  for (const at of gone) {
    const own = columnsOf(base[at] as Expr);
    pair(
      at,
      [...fresh].find((to) => columnsOf(next[to] as Expr) === own),
    );
  }
  for (const at of gone) if (changed.get(at) === undefined) pair(at, at);
  return { changed, added: [...fresh].map((at) => next[at] as Expr) };
}
