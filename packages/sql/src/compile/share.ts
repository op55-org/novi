import type { ResolvedCustom, ResolvedExpr, ResolvedNamed, ResolvedStage } from "@novi/query";
import type { Compiled } from "../dialect.ts";
import { raw, type Sql, sql } from "../sql.ts";
import type { CallObserver } from "./expr.ts";

/**
 * Parts of a step computed once. A dialect's writer may use an argument
 * more than once: a guard tests a double before computing with it, a
 * reading is converted through the offsets either side of it. An argument
 * that is itself such a call is then written several times, and each level
 * of an expression multiplies the statement (ten additions guarded on
 * PostgreSQL, or ten moves of a time, would pass `MAX_STATEMENT_SIZE`).
 *
 * So the step is compiled once on trial, each call's SQL replaced by a
 * stand-in as soon as it is written, to see which arguments each writer
 * repeats and how large each would be. An argument written more than once
 * whose SQL is at least `SHARED_SIZE` becomes a custom column of the step,
 * computed in a select of its own before the step's (`QueryCompiler`'s
 * layers) and read there by name, so the statement grows with the question
 * rather than with the product of its repeats. Only a part that reads a
 * column, holds no aggregate, and is not a condition is taken out: those
 * are computed for each row before the step's own select, and a constant
 * stays where the engine can fold it.
 */
export const SHARED_SIZE = 500;

/**
 * The size from which a part repeated in a select computed once for each
 * group (`CallContext.perGroup`) is shared: there a guard repeats its
 * operands many times, and a select more over the groups costs nothing
 * that matters.
 */
export const GROUP_SHARED_SIZE = 64;

/** What a reference to a shared part adds to a statement, about: its select's alias and the column's. */
const REFERENCE_SIZE = 8;

/** How many times each of `targets` is written out in `root`, sharing counted. */
function occurrences(root: Sql, targets: ReadonlySet<Sql>): Map<Sql, number> {
  const counts = new Map<Sql, number>();
  // Each fragment's count of each target below it; fragments are shared, so each is walked once.
  const below = new Map<Sql, Map<Sql, number>>();
  const walk = (fragment: Sql): Map<Sql, number> => {
    const known = below.get(fragment);
    if (known !== undefined) return known;
    const found = new Map<Sql, number>();
    if (targets.has(fragment)) found.set(fragment, 1);
    else {
      for (const part of fragment.parts) {
        if ("kind" in part) continue;
        for (const [target, count] of walk(part)) {
          found.set(target, (found.get(target) ?? 0) + count);
        }
      }
    }
    below.set(fragment, found);
    return found;
  };
  for (const [target, count] of walk(root)) counts.set(target, count);
  return counts;
}

/** Whether an expression can be computed for each row before the step: it reads a column, and holds no aggregate or output. */
function separable(expr: ResolvedExpr): boolean {
  if (expr.kind !== "call" || expr.aggregate || expr.type === "boolean") return false;
  let reads = false;
  const stack: ResolvedExpr[] = [expr];
  while (stack.length > 0) {
    const next = stack.pop() as ResolvedExpr;
    if (next.kind === "output" || next.kind === "attribute" || next.kind === "invalid")
      return false;
    if (next.kind === "column" || next.kind === "custom") reads = true;
    if (next.kind === "call") stack.push(...next.args);
  }
  return reads;
}

/**
 * An observer for a trial compile (`ExprCompiler`), and the arguments it
 * found to share once the compile is done.
 */
export function shareFinder(threshold = SHARED_SIZE): {
  observe: CallObserver;
  shared: Set<ResolvedExpr>;
} {
  const shared = new Set<ResolvedExpr>();
  /** What each stand-in would have written, shared parts written as references. */
  const sizes = new Map<Sql, number>();
  const observe: CallObserver = (call, args, compiled) => {
    const own = new Set(args.map((arg) => arg.sql));
    const counts = occurrences(compiled.sql, own);
    let size = compiled.sql.size;
    call.args.forEach((arg, index) => {
      const written = (args[index] as Compiled).sql;
      const count = counts.get(written) ?? 0;
      if (count === 0) return;
      const full = sizes.get(written) ?? written.size;
      let each = full;
      if (count > 1 && full >= threshold && separable(arg)) {
        shared.add(arg);
        each = REFERENCE_SIZE;
      }
      size += count * (each - written.size);
    });
    const standIn = sql`${raw("?")}`;
    sizes.set(standIn, size);
    return { ...compiled, sql: standIn };
  };
  return { observe, shared };
}

/** Functions of several operands computed as each operand taken in turn: `a + b + c` is `(a + b) + c`. */
const PAIRWISE = new Set(["+", "*"]);

/**
 * `stage` with each sum or product of more than two operands written as
 * pairs, left to right, as every engine computes it: so a dialect that
 * writes each pair through a guard (`guardedSum`) sees two operands, and a
 * pair it repeats can be shared like any other part.
 */
export function pairwise(stage: ResolvedStage): ResolvedStage {
  let changed = false;
  const done = new Map<ResolvedExpr, ResolvedExpr>();
  const rewrite = (expr: ResolvedExpr): ResolvedExpr => {
    const known = done.get(expr);
    if (known !== undefined) return known;
    let next: ResolvedExpr = expr;
    if (expr.kind === "call") {
      const args = expr.args.map(rewrite);
      if (args.some((arg, index) => arg !== expr.args[index])) next = { ...expr, args };
      if (PAIRWISE.has(expr.fn.name) && args.length > 2) {
        let left = args[0] as ResolvedExpr;
        for (const right of args.slice(1, -1)) {
          const pair = [left, right];
          const rule = expr.fn.returns;
          left = {
            ...expr,
            args: pair,
            type:
              typeof rule === "function" ? rule({ args: pair, options: expr.options }) : expr.type,
            aggregate: pair.some((arg) => arg.kind === "call" && arg.aggregate),
          };
        }
        next = { ...expr, args: [left, args[args.length - 1] as ResolvedExpr] };
      }
    } else if (expr.kind === "custom") {
      const definition = rewrite(expr.definition);
      if (definition !== expr.definition) next = { ...expr, definition };
    }
    if (next !== expr) changed = true;
    done.set(expr, next);
    return next;
  };
  const named = (entry: ResolvedNamed): ResolvedNamed => ({ ...entry, expr: rewrite(entry.expr) });
  const rewritten: ResolvedStage = {
    ...stage,
    custom: stage.custom.map(named),
    filters: stage.filters.map(rewrite),
    breakouts: stage.breakouts.map(named),
    aggregations: stage.aggregations.map(named),
    outputs: stage.outputs.map((output) => ({ ...output, expr: rewrite(output.expr) })),
    orderBy: stage.orderBy.map((order) => ({ ...order, expr: rewrite(order.expr) })),
  };
  return changed ? rewritten : stage;
}

/**
 * `stage` with each of `shared` made a custom column of its own, added
 * after the step's custom columns, and read through it wherever it was.
 * The added count is returned with it.
 */
export function withShared(
  stage: ResolvedStage,
  shared: ReadonlySet<ResolvedExpr>,
): { stage: ResolvedStage; added: number } {
  if (shared.size === 0) return { stage, added: 0 };
  const custom: ResolvedNamed[] = [...stage.custom];
  const done = new Map<ResolvedExpr, ResolvedExpr>();
  const rewrite = (expr: ResolvedExpr): ResolvedExpr => {
    const known = done.get(expr);
    if (known !== undefined) return known;
    let next: ResolvedExpr = expr;
    if (expr.kind === "call") {
      const args = expr.args.map(rewrite);
      if (args.some((arg, index) => arg !== expr.args[index])) next = { ...expr, args };
      if (shared.has(expr)) {
        const index = custom.length;
        const name = `shared_${index}`;
        custom.push({ name, expr: next, path: expr.path });
        const reference: ResolvedCustom = {
          kind: "custom",
          name,
          index,
          definition: next,
          type: expr.type,
          path: expr.path,
        };
        next = reference;
      }
    } else if (expr.kind === "custom") {
      const definition = rewrite(expr.definition);
      if (definition !== expr.definition) next = { ...expr, definition };
    }
    done.set(expr, next);
    return next;
  };
  const count = stage.custom.length;
  for (let index = 0; index < count; index++) {
    const named = custom[index] as ResolvedNamed;
    custom[index] = { ...named, expr: rewrite(named.expr) };
  }
  const named = (entry: ResolvedNamed): ResolvedNamed => ({ ...entry, expr: rewrite(entry.expr) });
  const rewritten: ResolvedStage = {
    ...stage,
    filters: stage.filters.map(rewrite),
    breakouts: stage.breakouts.map(named),
    aggregations: stage.aggregations.map(named),
    outputs: stage.outputs.map((output) => ({ ...output, expr: rewrite(output.expr) })),
    orderBy: stage.orderBy.map((order) => ({ ...order, expr: rewrite(order.expr) })),
    custom,
  };
  return { stage: rewritten, added: custom.length - count };
}
