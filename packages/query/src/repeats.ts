import type { Diagnostic } from "./diagnostics.ts";
import { exprText, humanize } from "./display.ts";
import type {
  ResolvedCall,
  ResolvedExpr,
  ResolvedJoin,
  ResolvedRelation,
  ResolvedStage,
  ScopeColumn,
} from "./resolved.ts";

/**
 * Joins that repeat rows. "Sum of Price from Products joined with Orders"
 * adds each product's price once for every matching order: that is what SQL
 * says, and almost never what the person meant. The answer is left as it
 * is; one warning on the join says which summaries it changes.
 */

/**
 * Aggregates whose value changes when a row is counted more than once.
 */
const REPEAT_SENSITIVE = new Set([
  "count",
  "count-if",
  "sum",
  "sum-if",
  "share",
  "avg",
  "median",
  "percentile",
  "stddev",
  "variance",
]);

/** Aggregates a repeated row does not change: a minimum, a maximum, a count of distinct values. */
const REPEAT_SAFE = new Set(["min", "max", "count-distinct", "approx-distinct"]);

/**
 * One warning for each explicit join of a stage that may match several rows
 * of what the stage reads, at the join, naming the stage's summaries it
 * changes: those with an aggregate sensitive to repeats that reads no
 * column (a count of rows) or a column that is not the join's own. A join
 * that changes none of them is not warned about. A summary whose aggregate
 * the library cannot place (one a plugin adds) is not named; the warning
 * says other summaries may be changed too.
 *
 * A join matches at most one row when its condition equates, among other
 * conditions, the joined table's single-column primary key with something;
 * or, for a saved question, its one grouping, or nothing when it returns
 * one row. A lookup through a foreign key (`via`) is not judged: it matches
 * at most one row where its target holds each value once, which nothing
 * here can tell.
 */
export function repeatedRows(stage: ResolvedStage, source: ResolvedRelation): Diagnostic[] {
  const repeating = stage.joins.filter((join) => !matchesAtMostOne(join));
  if (repeating.length === 0 || stage.aggregations.length === 0) return [];
  const memo = new Map<ResolvedExpr, ReadonlySet<ScopeColumn>>();
  const summaries = stage.aggregations.map((named) => {
    const calls = aggregateCalls(named.expr);
    const reads = (keep: (name: string) => boolean) =>
      calls.filter((call) => keep(call.fn.name)).map((call) => [...columnsRead(call, memo)]);
    return {
      name: named.displayName ?? exprText(named.expr),
      sensitive: reads((name) => REPEAT_SENSITIVE.has(name)),
      unplaced: reads((name) => !REPEAT_SENSITIVE.has(name) && !REPEAT_SAFE.has(name)),
    };
  });
  const warnings: Diagnostic[] = [];
  for (const join of repeating) {
    const own = (column: ScopeColumn) =>
      column.from.kind === "join" && column.from.alias === join.alias;
    // A call is changed by the join when it counts rows or reads anything but the join's own columns.
    const changed = (read: ScopeColumn[]) => read.length === 0 || read.some((c) => !own(c));
    const named: string[] = [];
    let unsure = false;
    for (const summary of summaries) {
      if (summary.sensitive.some(changed)) named.push(summary.name);
      else if (summary.unplaced.some(changed)) unsure = true;
    }
    if (named.length === 0 && !unsure) continue;
    warnings.push({
      path: join.path,
      code: "join-repeats-rows",
      message: repeatsMessage(joinName(join), inputName(stage, source), named, unsure),
      severity: "warning",
    });
  }
  return warnings;
}

/**
 * "Reviews can match a row of Orders several times, so Sum of Net and Count
 * count those rows more than once." Followed by what to do about it.
 */
function repeatsMessage(joined: string, rows: string, named: string[], unsure: boolean): string {
  const opening = `${joined} can match a row of ${rows} several times, so`;
  const remedy = `To count each row once, join a question that summarizes ${joined} instead.`;
  if (named.length === 0) {
    return `${opening} some summaries may count those rows more than once. ${remedy}`;
  }
  const verb = named.length === 1 ? "counts" : "count";
  const others = unsure ? ", and other summaries may too" : "";
  return `${opening} ${andList(named)} ${verb} those rows more than once${others}. ${remedy}`;
}

/** "A", "A and B", "A, B and C", as the question sentence lists its parts. */
function andList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function joinName(join: ResolvedJoin): string {
  return join.columns[0]?.prefix ?? humanize(join.alias);
}

/** What the rows a stage reads are called: its table or question, or the previous step. */
function inputName(stage: ResolvedStage, source: ResolvedRelation): string {
  if (stage.index > 0) return "the previous step";
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  return "the source";
}

/**
 * The aggregate calls in an expression, outermost first. Each custom column
 * is walked once, however often it is used, so the walk is linear in the
 * size of the question.
 */
function aggregateCalls(
  expr: ResolvedExpr,
  seen: Set<ResolvedExpr> = new Set(),
  found: ResolvedCall[] = [],
): ResolvedCall[] {
  if (expr.kind === "custom") {
    if (!seen.has(expr.definition)) {
      seen.add(expr.definition);
      aggregateCalls(expr.definition, seen, found);
    }
  } else if (expr.kind === "call") {
    if (expr.fn.kind === "aggregate") found.push(expr);
    else for (const arg of expr.args) aggregateCalls(arg, seen, found);
  }
  return found;
}

/**
 * The columns an expression reads, through the custom columns it uses.
 * Each custom column's are found once and kept in `memo`, so a chain of
 * custom columns built on each other is walked in linear time.
 */
function columnsRead(
  expr: ResolvedExpr,
  memo: Map<ResolvedExpr, ReadonlySet<ScopeColumn>>,
): ReadonlySet<ScopeColumn> {
  switch (expr.kind) {
    case "column":
      return new Set([expr.column]);
    case "custom": {
      const known = memo.get(expr.definition);
      if (known) return known;
      const found = columnsRead(expr.definition, memo);
      memo.set(expr.definition, found);
      return found;
    }
    case "call": {
      const found = new Set<ScopeColumn>();
      for (const arg of expr.args) for (const column of columnsRead(arg, memo)) found.add(column);
      return found;
    }
    default:
      return new Set();
  }
}

/**
 * Whether every row of the stage's input matches at most one row of the
 * join: its condition equates the joined table's single-column primary key
 * (or a saved question's one grouping) with something, or the question
 * returns one row. Otherwise a row may match several, and measures of the
 * stage may count it more than once.
 */
export function matchesAtMostOne(join: ResolvedJoin): boolean {
  const source = join.source;
  let unique: ReadonlySet<string>;
  if (source.type === "table") {
    const keys = source.relation.columns.filter((column) => column.primaryKey);
    unique = new Set(keys.length === 1 && keys[0] ? [keys[0].name] : []);
  } else if (source.type === "question") {
    // A question whose columns are all groupings and summaries has one row
    // per value of its groupings: one row when it has none.
    const columns = source.columns;
    if (columns.some((column) => column.kind === "raw")) unique = new Set();
    else {
      const groupings = columns.filter((column) => column.kind === "breakout");
      if (groupings.length === 0) return true;
      unique = new Set(groupings.length === 1 && groupings[0] ? [groupings[0].name] : []);
    }
  } else {
    // A table or question that is gone has its own error.
    return true;
  }
  if (unique.size === 0) return false;
  const own = (expr: ResolvedExpr | undefined): expr is Extract<ResolvedExpr, { kind: "column" }> =>
    expr?.kind === "column" &&
    expr.column.from.kind === "join" &&
    expr.column.from.alias === join.alias;
  return conjuncts(join.on).some((condition) => {
    if (condition.kind !== "call" || condition.fn.name !== "=" || condition.args.length !== 2) {
      return false;
    }
    const [left, right] = condition.args;
    return (
      (own(left) && unique.has(left.column.name) && !own(right)) ||
      (own(right) && unique.has(right.column.name) && !own(left))
    );
  });
}

/** The conditions that must all hold: the arguments of `and`, nested `and`s included. */
function conjuncts(expr: ResolvedExpr): ResolvedExpr[] {
  if (expr.kind === "call" && expr.fn.name === "and") return expr.args.flatMap(conjuncts);
  return [expr];
}
