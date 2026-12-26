import type { Expr } from "@novi/core";
import { lit } from "@novi/core";
import type { ResolvedQuery } from "./resolved.ts";

/** Where a result column comes from. */
export type Origin =
  | { kind: "breakout"; stage: number; index: number }
  | { kind: "aggregation"; stage: number; index: number }
  | { kind: "raw"; stage: number; ref: Expr };

/** Follows a result column back through stages that pass it on, to the stage that made it. */
export function originOf(resolved: ResolvedQuery, stageIndex: number, outputIndex: number): Origin {
  const stage = resolved.stages[stageIndex];
  const output = stage?.outputs[outputIndex];
  if (!stage || !output) return { kind: "raw", stage: stageIndex, ref: lit(null) };
  if (stage.grouped) {
    return outputIndex < stage.breakouts.length
      ? { kind: "breakout", stage: stageIndex, index: outputIndex }
      : { kind: "aggregation", stage: stageIndex, index: outputIndex - stage.breakouts.length };
  }
  const expr = output.expr;
  if (
    expr.kind === "column" &&
    stageIndex > 0 &&
    expr.column.from.kind === "source" &&
    expr.column.read.type === "position"
  ) {
    return originOf(resolved, stageIndex - 1, expr.column.read.index);
  }
  if (expr.kind === "custom")
    return { kind: "raw", stage: stageIndex, ref: { type: "custom", name: expr.name } };
  if (expr.kind === "column") return { kind: "raw", stage: stageIndex, ref: expr.column.ref };
  return { kind: "raw", stage: stageIndex, ref: lit(null) };
}
