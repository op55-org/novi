import type { BaseType, Json } from "@novi/core";
import { timePartSchema, timeUnitSchema } from "@novi/core";
import { z } from "zod";
import type { ResolvedCall, ResolvedExpr } from "../resolved.ts";
import { commonType, familyOf } from "../types.ts";
import type { CallInfo, FunctionDef, ParamDef } from "./registry.ts";

/** Helpers for writing function definitions. */

/**
 * A definition with the defaults most functions share: a scalar function,
 * described by its name, missing when any argument is missing.
 */
export function define(
  def: Omit<FunctionDef, "kind" | "description" | "missing"> & {
    kind?: FunctionDef["kind"];
    description?: string;
    missing?: FunctionDef["missing"];
  },
): FunctionDef {
  return { kind: "scalar", description: def.displayName, missing: "any", ...def };
}

export const param = (
  name: string,
  type: ParamDef["type"],
  extra: Omit<ParamDef, "name" | "type"> = {},
): ParamDef => ({ name, type, ...extra });

/** The common type of the given arguments (by index), `unknown` when none fits. */
export function commonOf(call: CallInfo, indexes: readonly number[]): BaseType {
  let type: BaseType = "unknown";
  for (const index of indexes) {
    const arg = call.args[index];
    if (!arg) continue;
    type = commonType(type, arg.type) ?? "unknown";
  }
  return type;
}

/** The first argument's type, or `unknown`. */
export const firstType = (call: CallInfo): BaseType => call.args[0]?.type ?? "unknown";

/** Whether an argument is a literal (a constant). */
export const isLiteralArg = (call: CallInfo, index: number): boolean =>
  call.args[index]?.kind === "literal";

/** Units no shorter than a day: a date stays a date when truncated or moved by them. */
export const DAY_OR_LONGER = new Set(["day", "week", "month", "quarter", "year"]);

/** A date when the input is a date and the unit is a day or longer; a datetime otherwise. */
export function temporalResult(call: CallInfo): BaseType {
  const unit = call.options.unit;
  return firstType(call) === "date" && typeof unit === "string" && DAY_OR_LONGER.has(unit)
    ? "date"
    : "datetime";
}

/** A number type that holds the first argument's values after an aggregate such as `sum`. */
export function numericResult(call: CallInfo): BaseType {
  const type = firstType(call);
  return familyOf(type) === "number" ? type : "float";
}

/** Options shared by several functions. */
export const options = {
  unit: z.strictObject({ unit: timeUnitSchema }),
  part: z.strictObject({ part: timePartSchema }),
  textMatch: z.strictObject({ caseSensitive: z.boolean().optional() }),
} satisfies Record<string, z.ZodType<Record<string, Json>>>;

/**
 * A call's argument at `index`, for expansions. `resolve` has checked the
 * arguments' count, so a missing one is a programming error.
 */
export function argAt(call: ResolvedCall, index: number): ResolvedExpr {
  const arg = call.args[index];
  if (arg === undefined) throw new Error(`"${call.fn.name}" has no argument ${index}.`);
  return arg;
}
