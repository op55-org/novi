import type { ColumnExpr, Expr, JoinSource, StructuredQuery } from "@novi/core";
import { addJoin, type EditContext } from "./edits.ts";
import { joinFits } from "./keys.ts";
import { resolve } from "./resolve.ts";
import { type ScopeEntry, type ScopeGroup, scopeOf } from "./scope.ts";

/**
 * Joins as the builder edits them: data from another table or question,
 * matched on pairs of columns whose values must be equal, one the step
 * reads and one of the joined data. A join through a foreign key is one
 * pair (`joinCondition` proposes it).
 */

/** Two columns whose values must match: one the step reads, one of the joined table or question. */
export interface JoinPair {
  /** A column of the step's input, of an earlier join, or one foreign key away. */
  left: ColumnExpr;
  /** A column of the join itself (`join` is its alias). */
  right: ColumnExpr;
}

/**
 * The pairs a join's condition is made of: one equality of a column on
 * each side, or several joined by `and`. Undefined for any other
 * condition, which the builder shows but does not change.
 */
export function joinPairs(on: Expr, alias: string): JoinPair[] | undefined {
  const conditions = on.type === "call" && on.fn === "and" ? on.args : [on];
  const pairs: JoinPair[] = [];
  for (const condition of conditions) {
    if (condition.type !== "call" || condition.fn !== "=" || condition.args.length !== 2) {
      return undefined;
    }
    const [a, b] = condition.args;
    if (a?.type !== "column" || b?.type !== "column") return undefined;
    const own = (column: ColumnExpr) => column.join === alias;
    if (own(b) && !own(a)) pairs.push({ left: a, right: b });
    else if (own(a) && !own(b)) pairs.push({ left: b, right: a });
    else return undefined;
  }
  return pairs.length > 0 ? pairs : undefined;
}

/** The condition that the columns of each pair are equal: one equality, or several joined by `and`. */
export function pairsCondition(pairs: readonly JoinPair[]): Expr {
  const equalities: Expr[] = pairs.map((pair) => ({
    type: "call",
    fn: "=",
    args: [pair.left, pair.right],
  }));
  return equalities.length === 1 && equalities[0]
    ? equalities[0]
    : { type: "call", fn: "and", args: equalities };
}

/** The columns each side of a join may pair. */
export interface JoinSides {
  /** Whether this pair can be used in the condition. */
  fits(left: ScopeEntry, right: ScopeEntry): boolean;
  /** The join's alias: the one it has, or, for a join being added, the one `addJoin` will give it. */
  alias: string;
  /**
   * What the step reads at the join, by where it comes from: its input,
   * the joins before this one, and the tables one foreign key away.
   */
  left: ScopeGroup[];
  /** The joined table's or question's columns, each referring to them through `alias`. */
  right: ScopeEntry[];
  /** What the joined data is called, as its columns are grouped: "Products". */
  joined: string;
}

/**
 * The columns the builder offers to pair for a join of `source` being
 * added to `stage`, or for the join at `index` being changed. With
 * `buildableOnly`, what the person may not build on is left out, and a
 * source they may not build on has no sides. Undefined when the stage, the
 * join, or the source is not there.
 */
export function joinSides(
  query: StructuredQuery,
  stage: number,
  join: { source: JoinSource } | { index: number },
  context: EditContext,
): JoinSides | undefined {
  const result = tryJoinSides(query, stage, join, context);
  return typeof result === "string" ? undefined : result;
}

/** The picker hides refused choices. An edit needs the trial's reason. */
export function tryJoinSides(
  query: StructuredQuery,
  stage: number,
  join: { source: JoinSource } | { index: number },
  context: EditContext,
): JoinSides | string | undefined {
  let at = query;
  let index: number;
  if ("source" in join) {
    // The join as it would be added, on a condition that holds, so its columns are in scope.
    const trial = addJoin(
      query,
      stage,
      { source: join.source, strategy: "left", on: () => ({ type: "literal", value: true }) },
      context,
    );
    if (trial.refused !== undefined) return trial.refused;
    at = trial.query;
    index = (at.stages[stage]?.joins?.length ?? 0) - 1;
  } else {
    index = join.index;
  }
  const alias = at.stages[stage]?.joins?.[index]?.alias;
  if (alias === undefined) return undefined;
  const resolved = resolve(at, context.metadata, context);
  if (resolved.stages[stage]?.joins[index]?.source.type === "missing") return undefined;
  const groups = scopeOf(resolved, stage, { clause: "joins", index }, context.metadata, {
    buildableOnly: context.buildableOnly,
  });
  const right = groups.find((group) => group.kind === "join" && group.join === alias);
  if (!right) return undefined;
  return {
    alias,
    fits: (a, b) =>
      joinFits(
        a,
        b,
        resolved.stages[stage]?.joins[index]?.combined ? undefined : resolved.keyTypes,
      ),
    left: groups.filter((group) => group !== right),
    right: right.columns,
    joined: right.displayName,
  };
}
