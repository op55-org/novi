import type { ResolvedExpr, ResolvedQuery, ResolvedStage, ScopeColumn } from "@novi/query";

/**
 * Filters moved into the stage whose rows they read, so a filter on a bin
 * or a time bucket a stage before made is compared there, where it is a
 * range of the stored column an engine can prune with (`compareBinned`,
 * R3), rather than on the computed value, which reads everything.
 *
 * A filter of a later stage moves into the stage before it (or into the
 * last stage of the saved question it reads) only where that gives the
 * same rows:
 *
 * - the earlier stage has no limit, which would pick its rows before the
 *   filter did;
 * - the later stage has no right or full join, which would bring back rows
 *   with the column missing that the filter then no longer removes;
 * - the filter is one of the stage's filters (a top-level `and` term) and
 *   reads one column of its input, and nothing else but constants;
 * - that column is one of the earlier stage's groupings (all of a group's
 *   rows share it), or a row's own column where it does not group;
 * - and it is a bin or a time bucket: made there, or made in a stage
 *   before (or a saved question it reads) and passed on unchanged, so the
 *   filter moves on until it reaches the stage that made it.
 *
 * The filter keeps its meaning, missing values included (R5): a negation
 * keeps rows whose value is missing wherever it is compared.
 */

/** What a filter is moved as, and which filters stay. */
export interface Moved {
  /** Filters for the earlier stage, written in its terms. */
  moved: ResolvedExpr[];
  /** Filters that stay in the later stage. */
  kept: ResolvedExpr[];
}

/** The saved questions a query reads, by id, as the compiler has them. */
export type Questions = Readonly<
  Record<string, { type: "structured"; resolved: ResolvedQuery } | { type: "native" | "input" }>
>;

/** One column of a stage's scope, by where it is read from. */
function keyOf(column: ScopeColumn): string {
  const from =
    column.from.kind === "join"
      ? `join:${column.from.alias}`
      : column.from.kind === "via"
        ? `via:${column.from.path.join("\u0000")}`
        : "source";
  const read = column.read.type === "table" ? column.read.info.name : String(column.read.index);
  return `${from}\u0001${read}`;
}

/** An expression with custom columns followed to their definitions. */
function unwrapped(expr: ResolvedExpr): ResolvedExpr {
  let inner = expr;
  while (inner.kind === "custom") inner = inner.definition;
  return inner;
}

/**
 * Whether output `index` of stage `at` of `query` is a bin or a time
 * bucket: made there, or a column of its input that is one, followed
 * through the stages before and the saved question the first reads.
 */
function binOrBucket(
  query: ResolvedQuery,
  at: number,
  index: number,
  questions: Questions,
): boolean {
  const output = query.stages[at]?.outputs[index];
  if (output === undefined) return false;
  const expr = unwrapped(output.expr);
  if (expr.kind === "call") return expr.fn.name === "bin" || expr.fn.name === "time-bucket";
  if (expr.kind !== "column" || expr.column.from.kind !== "source") return false;
  if (expr.column.read.type !== "position") return false;
  if (at > 0) return binOrBucket(query, at - 1, expr.column.read.index, questions);
  const source = query.source;
  if (source.type !== "question") return false;
  const nested = questions[source.questionId];
  if (nested?.type !== "structured") return false;
  const last = nested.resolved.stages.length - 1;
  const name = source.columns[expr.column.read.index]?.name;
  const found = nested.resolved.stages[last]?.outputs.findIndex((each) => each.name === name);
  return found !== undefined && found >= 0 && binOrBucket(nested.resolved, last, found, questions);
}

/** The one input column `expr` reads, if it reads exactly one and only constants beside it. */
function soleColumn(expr: ResolvedExpr): ScopeColumn | undefined {
  let found: ScopeColumn | undefined;
  let alone = true;
  const visit = (node: ResolvedExpr): void => {
    switch (node.kind) {
      case "column":
        if (found !== undefined && keyOf(found) !== keyOf(node.column)) alone = false;
        found = node.column;
        return;
      case "custom":
        visit(node.definition);
        return;
      case "call":
        if (node.aggregate) alone = false;
        for (const arg of node.args) visit(arg);
        return;
      case "literal":
        return;
      default:
        alone = false;
    }
  };
  visit(expr);
  return alone ? found : undefined;
}

/** `expr` with `column` replaced by `by`, and custom columns by their definitions. */
function replaced(expr: ResolvedExpr, column: ScopeColumn, by: ResolvedExpr): ResolvedExpr {
  switch (expr.kind) {
    case "column":
      return keyOf(expr.column) === keyOf(column) ? by : expr;
    case "custom":
      return replaced(expr.definition, column, by);
    case "call":
      return { ...expr, args: expr.args.map((arg) => replaced(arg, column, by)) };
    default:
      return expr;
  }
}

/**
 * The filters of `later` that move into `earlier`, the stage whose rows
 * `later` reads: `outputOf` gives the output of `earlier` an input column
 * of `later` is, by position, and `binned` whether that output is a bin or
 * a time bucket (`binOrBucket`).
 */
function movableFilters(
  later: ResolvedStage,
  earlier: ResolvedStage,
  outputOf: (column: ScopeColumn) => number | undefined,
  binned: (index: number) => boolean,
): Moved {
  const kept: ResolvedExpr[] = [];
  const moved: ResolvedExpr[] = [];
  const blocked =
    earlier.limit !== undefined ||
    later.joins.some((join) => join.strategy === "right" || join.strategy === "full");
  for (const filter of later.filters) {
    const column = blocked ? undefined : soleColumn(filter);
    const index =
      column !== undefined && column.from.kind === "source" ? outputOf(column) : undefined;
    const output = index === undefined ? undefined : earlier.outputs[index];
    const own = index !== undefined && (!earlier.grouped || index < earlier.breakouts.length);
    if (column === undefined || index === undefined || output === undefined || !own) {
      kept.push(filter);
    } else if (!binned(index)) {
      kept.push(filter);
    } else {
      moved.push(replaced(filter, column, output.expr));
    }
  }
  return { moved, kept };
}

/**
 * The stages of `query` with every filter that can move moved into the
 * stage before, from the last stage back, so a filter can move through
 * several; `extra` are filters the query reading this one moved into its
 * last stage.
 */
export function withFiltersMoved(
  query: ResolvedQuery,
  extra: readonly ResolvedExpr[],
  questions: Questions,
): ResolvedStage[] {
  const out = query.stages.map((stage) => ({ ...stage, filters: [...stage.filters] }));
  const last = out[out.length - 1];
  if (last !== undefined) last.filters.push(...extra);
  for (let index = out.length - 1; index >= 1; index--) {
    const later = out[index] as ResolvedStage;
    const earlier = out[index - 1] as ResolvedStage;
    const { moved, kept } = movableFilters(
      later,
      earlier,
      (column) => (column.read.type === "position" ? column.read.index : undefined),
      (output) => binOrBucket(query, index - 1, output, questions),
    );
    later.filters = kept;
    earlier.filters.push(...moved);
  }
  return out;
}

/**
 * The filters of `first`, the first stage of `query`, that move into the
 * last stage of the saved question it reads, and the stage without them.
 */
export function intoQuestion(
  query: ResolvedQuery,
  first: ResolvedStage,
  questions: Questions,
): { stage: ResolvedStage; moved: ResolvedExpr[] } {
  const source = query.source;
  const nested = source.type === "question" ? questions[source.questionId] : undefined;
  if (source.type !== "question" || nested?.type !== "structured") {
    return { stage: first, moved: [] };
  }
  const lastIndex = nested.resolved.stages.length - 1;
  const last = nested.resolved.stages[lastIndex];
  if (last === undefined) return { stage: first, moved: [] };
  const byName = new Map(last.outputs.map((output, index) => [output.name, index]));
  const { moved, kept } = movableFilters(
    first,
    last,
    (column) =>
      column.read.type === "position"
        ? byName.get(source.columns[column.read.index]?.name ?? "")
        : undefined,
    (output) => binOrBucket(nested.resolved, lastIndex, output, questions),
  );
  return { stage: { ...first, filters: kept }, moved };
}
