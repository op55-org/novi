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
 * is; a warning on the measure says why it may surprise.
 */

/**
 * Aggregates whose value changes when a row is counted more than once. A
 * minimum, a maximum, and a distinct count do not.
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

/**
 * Warnings for a stage's measures that read rows an explicit join of the
 * stage may repeat: an aggregation sensitive to repeats that reads a column
 * of the stage's input (or reached from it through foreign keys) or of
 * another join, while a join may match several rows. A join matches at most
 * one row when its condition equates, among other conditions, the joined
 * table's single-column primary key with something; or, for a saved
 * question, its one grouping, or nothing when it returns one row. Joins
 * through foreign keys (`via`) match at most one row.
 */
export function repeatedRows(stage: ResolvedStage, source: ResolvedRelation): Diagnostic[] {
  const repeating = stage.joins.filter((join) => !matchesAtMostOne(join));
  if (repeating.length === 0) return [];
  const warnings: Diagnostic[] = [];
  for (const named of stage.aggregations) {
    const read = sensitiveCalls(named.expr).flatMap(columnsRead);
    const found = repeating
      .map((join) => ({
        join,
        column: read.find(
          (column) => !(column.from.kind === "join" && column.from.alias === join.alias),
        ),
      }))
      .find((candidate) => candidate.column !== undefined);
    if (!found?.column) continue;
    const measure = named.displayName ?? exprText(named.expr);
    const rows = rowsName(found.column, stage, source);
    const joined = joinName(found.join);
    warnings.push({
      path: named.path,
      code: "join-repeats-rows",
      message: `${measure} counts each row of ${rows} once for every matching row of ${joined}. To count each row once, join a question that summarizes ${joined} instead.`,
      severity: "warning",
    });
  }
  return warnings;
}

function joinName(join: ResolvedJoin): string {
  return join.columns[0]?.prefix ?? humanize(join.alias);
}

/** What the rows a column comes from are called: the input's table, or another join's. */
function rowsName(column: ScopeColumn, stage: ResolvedStage, source: ResolvedRelation): string {
  if (column.from.kind === "join") {
    const alias = column.from.alias;
    const join = stage.joins.find((candidate) => candidate.alias === alias);
    return join ? joinName(join) : humanize(alias);
  }
  if (stage.index > 0) return "the previous step";
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  return "the source";
}

/** The aggregate calls in an expression that a repeated row changes. */
function sensitiveCalls(expr: ResolvedExpr): ResolvedCall[] {
  if (expr.kind === "custom") return sensitiveCalls(expr.definition);
  if (expr.kind !== "call") return [];
  if (expr.fn.kind === "aggregate") return REPEAT_SENSITIVE.has(expr.fn.name) ? [expr] : [];
  return expr.args.flatMap(sensitiveCalls);
}

/** The columns an expression reads, through the custom columns it uses. */
function columnsRead(expr: ResolvedExpr): ScopeColumn[] {
  switch (expr.kind) {
    case "column":
      return [expr.column];
    case "custom":
      return columnsRead(expr.definition);
    case "call":
      return expr.args.flatMap(columnsRead);
    default:
      return [];
  }
}

/** Whether every row of the stage's input matches at most one row of the join. */
function matchesAtMostOne(join: ResolvedJoin): boolean {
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
