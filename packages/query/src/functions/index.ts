import { novisOwn } from "@novi/core";
import { AGGREGATE_FUNCTIONS } from "./aggregate.ts";
import { COMPARISON_FUNCTIONS, LOGIC_FUNCTIONS } from "./comparison.ts";
import { createFunctionRegistry, type FunctionDef, type FunctionRegistry } from "./registry.ts";
import { CAST_FUNCTIONS, CONDITIONAL_FUNCTIONS, MATH_FUNCTIONS, TEXT_FUNCTIONS } from "./scalar.ts";
import { BINNING_FUNCTIONS, TIME_FUNCTIONS } from "./time.ts";

/** Every function Novi defines, in the order the builder lists them. */
export const BUILTIN_FUNCTIONS: readonly FunctionDef[] = novisOwn([
  ...COMPARISON_FUNCTIONS,
  ...LOGIC_FUNCTIONS,
  ...TEXT_FUNCTIONS,
  ...MATH_FUNCTIONS,
  ...CONDITIONAL_FUNCTIONS,
  ...TIME_FUNCTIONS,
  ...BINNING_FUNCTIONS,
  ...AGGREGATE_FUNCTIONS,
  ...CAST_FUNCTIONS,
]);

let builtin: FunctionRegistry | undefined;

/**
 * A registry of the built-in functions, used when a caller passes none. It
 * refuses new functions: to add some, make a registry of your own with
 * `createFunctionRegistry([...BUILTIN_FUNCTIONS, ...yours])` and pass it.
 */
export function builtinFunctions(): FunctionRegistry {
  if (!builtin) {
    const registry = createFunctionRegistry(BUILTIN_FUNCTIONS);
    builtin = {
      get: registry.get,
      list: registry.list,
      register() {
        throw new Error(
          "The built-in registry is shared; make a registry of your own to add functions.",
        );
      },
    };
  }
  return builtin;
}
