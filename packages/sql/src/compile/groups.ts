import type { QueryColumn } from "@novi/core";
import {
  expandCall,
  expansionBuilder,
  type FunctionRegistry,
  type ResolvedCall,
  type ResolvedColumn,
  type ResolvedExpr,
  type ResolvedNamed,
  type ResolvedStage,
  type ScopeColumn,
  type StageOutput,
} from "@novi/query";
import type { Dialect } from "../dialect.ts";
import { writerFor } from "../functions.ts";

/**
 * A step's aggregates computed once. A step that groups is written as two
 * selects where it needs to be: the inner one groups, and computes each
 * grouping and each distinct aggregate once, as the engine's own aggregate;
 * the one around it computes what combines them (a ratio, a margin, a
 * guard, a value made missing where it is not finite) from those, once for
 * each group, and sorts and limits. So no aggregate is written, or
 * computed, twice, however often a formula uses it or a guard repeats it,
 * and an index, a sort key, or a projection that serves an aggregate of a
 * column as stored still serves it.
 *
 * An aggregate the dialect writes as a formula of others (an expansion of
 * the registry, or `Dialect.expansions`) has its formula's aggregates
 * computed in the inner select and the rest in the one around it.
 */

/** The two steps a step that groups is written as (`splitGroups`). */
export interface Groups {
  /** The step that groups: the input's filters, joins, and custom columns, its groupings, and each aggregate once. */
  inner: ResolvedStage;
  /** The step around it, over the inner one's columns: every output, the order, and the limit. */
  outer: ResolvedStage;
  /** Whether the step around computes anything from the inner one's columns, rather than pass them on. */
  computes: boolean;
}

/**
 * The aggregates whose result over doubles may be an infinity or not a
 * number, made missing around them: a median's or a percentile's step
 * between two values can leave the range (`quantileOf`).
 */
const DOUBLE_AGGREGATES = new Set([
  "sum",
  "avg",
  "variance",
  "stddev",
  "min",
  "max",
  "median",
  "percentile",
]);

/** A key two expressions share exactly when they compute the same. */
function keyOf(expr: ResolvedExpr): string {
  switch (expr.kind) {
    case "column": {
      const from = expr.column.from;
      const place =
        from.kind === "source"
          ? "s"
          : from.kind === "join"
            ? `j:${from.alias}`
            : `v:${from.path.join("\u0000")}`;
      const read =
        expr.column.read.type === "table"
          ? `t:${expr.column.read.info.name}`
          : `p:${expr.column.read.index}`;
      return `col(${JSON.stringify([place, read])})`;
    }
    case "custom":
      return `custom(${expr.index})`;
    case "literal":
      return `lit(${JSON.stringify([expr.value, expr.as ?? null, expr.type])})`;
    case "output":
      return `out(${expr.index})`;
    case "call":
      return `${JSON.stringify([expr.fn.name, expr.options, expr.binning ?? null, expr.type])}(${expr.args.map(keyOf).join(",")})`;
    case "attribute":
      return `attr(${JSON.stringify(expr.name)})`;
    case "invalid":
      return `invalid(${JSON.stringify(expr.path)})`;
  }
}

/**
 * `stage` as two steps when it groups and something around its aggregates
 * would repeat or wrap one (`Groups`); undefined to write it as one select,
 * as when each output is a grouping or an aggregate used once that need not
 * be made missing where it is not finite. `bounded` says which outputs
 * must be (those the step sorts by or passes on).
 */
export function splitGroups(
  stage: ResolvedStage,
  dialect: Dialect,
  functions: FunctionRegistry,
  bounded: (output: number) => boolean,
): Groups | undefined {
  if (stage.aggregations.length === 0) return undefined;
  const breakouts = stage.breakouts.length;
  const atoms: ResolvedCall[] = [];
  const atomIndex = new Map<string, number>();
  let wraps = false;

  /** The aggregate as a formula of others, where the dialect writes it so. */
  const formula = (call: ResolvedCall): ResolvedExpr | undefined => {
    const own = dialect.expansions?.[call.fn.name]?.(call, expansionBuilder(functions, call.path));
    if (own !== undefined) return own;
    if (writerFor(call.fn, dialect) !== undefined) return undefined;
    return expandCall(call, functions);
  };

  const columns: ScopeColumn[] = [];
  const reference = (index: number, like: ResolvedExpr): ResolvedColumn => ({
    kind: "column",
    type: like.type,
    path: like.path,
    expr: { type: "column", name: (columns[index] as ScopeColumn).name },
    column: columns[index] as ScopeColumn,
  });

  // Each distinct aggregate, as a column of the inner step after the groupings.
  const atomColumn = (call: ResolvedCall, output: number | undefined): ResolvedColumn => {
    const key = keyOf(call);
    let index = atomIndex.get(key);
    if (index === undefined) {
      index = atoms.length;
      atoms.push(call);
      atomIndex.set(key, index);
      columns.push(scopeColumn(`a${index}`, call.type, breakouts + index));
    } else wraps = true;
    const double = DOUBLE_AGGREGATES.has(call.fn.name) && call.args[0]?.type === "float";
    if (double && (output === undefined || bounded(output))) wraps = true;
    return reference(breakouts + index, call);
  };

  /** `expr` over the inner step's columns; `output` is the output it is the whole of, if any. */
  const rewrite = (expr: ResolvedExpr, output: number | undefined): ResolvedExpr => {
    if (expr.kind !== "call") return expr;
    if (expr.fn.kind === "aggregate") {
      const expanded = formula(expr);
      if (expanded !== undefined) {
        wraps = true;
        return rewrite(expanded, undefined);
      }
      return atomColumn(expr, output);
    }
    if (!expr.aggregate) return expr;
    wraps = true;
    return { ...expr, args: expr.args.map((arg) => rewrite(arg, undefined)), aggregate: false };
  };

  stage.breakouts.forEach((named, index) => {
    columns.push(scopeColumn(`g${index}`, named.expr.type, index));
  });
  const outputs: StageOutput[] = stage.outputs.map((output, index) =>
    index < breakouts
      ? { ...output, expr: reference(index, output.expr) }
      : { ...output, expr: rewrite(output.expr, index) },
  );
  const orderBy = stage.orderBy.map((order) => ({
    ...order,
    expr: rewrite(order.expr, undefined),
  }));
  if (!wraps) return undefined;

  const aggregations: ResolvedNamed[] = atoms.map((call, index) => ({
    name: `a${index}`,
    expr: call,
    path: call.path,
  }));
  const inner: ResolvedStage = {
    ...stage,
    aggregations,
    outputs: [
      ...stage.outputs.slice(0, breakouts),
      ...aggregations.map((named) => ({
        name: named.name,
        expr: named.expr,
        column: describe(named.name, named.expr.type),
        path: named.path,
      })),
    ],
    orderBy: [],
    limit: undefined,
    someRows: true,
  };
  const outer: ResolvedStage = {
    index: stage.index,
    input: { type: "stage", index: stage.index },
    inputColumns: columns,
    joins: [],
    via: [],
    custom: [],
    filters: [],
    breakouts: [],
    aggregations: [],
    grouped: false,
    outputs,
    orderBy,
    limit: stage.limit,
    someRows: stage.someRows,
  };
  const computes = [
    ...outputs.map((output) => output.expr),
    ...orderBy.map((order) => order.expr),
  ].some((expr) => expr.kind === "call");
  return { inner, outer, computes };
}

/** What describes an inner step's column: only its type is read. */
function describe(name: string, baseType: QueryColumn["baseType"]): QueryColumn {
  return { name, displayName: name, baseType, kind: "raw", role: "measure" };
}

/** A column of the inner step, as the step around it reads it: by position. */
function scopeColumn(name: string, baseType: QueryColumn["baseType"], index: number): ScopeColumn {
  return {
    ref: { type: "column", name },
    name,
    outputName: name,
    displayName: name,
    baseType,
    semanticType: null,
    visibility: "visible",
    from: { kind: "source" },
    read: { type: "position", index, description: describe(name, baseType) },
  };
}
