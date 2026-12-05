import type { BaseType, TypeFamily } from "@novi/core";
import { builtinFunctions } from "./functions/index.ts";
import type {
  FunctionCategory,
  FunctionDef,
  FunctionKind,
  FunctionRegistry,
  OperatorInfo,
} from "./functions/registry.ts";
import { familyOf } from "./types.ts";

/**
 * What the builder may offer: the filter operators for a column's type, and
 * the functions that take a value of a type, limited to what the data
 * source's dialect supports.
 */

export interface ListingOptions {
  functions?: FunctionRegistry | undefined;
  /** The functions the data source's dialect can run; all when absent. */
  supports?: ReadonlySet<string> | undefined;
}

/** A filter operator offered for a column. */
export interface OperatorChoice {
  /** The function it calls. */
  fn: string;
  /** The words between the column and its values, for this column's type. */
  label: string;
  values: OperatorInfo["values"];
}

/** The filter operators for a column of `type`, in the registry's order. */
export function operatorsFor(type: BaseType, options: ListingOptions = {}): OperatorChoice[] {
  const family = familyOf(type);
  const functions = options.functions ?? builtinFunctions();
  const choices: OperatorChoice[] = [];
  for (const def of functions.list()) {
    const operator = def.operator;
    if (!operator) continue;
    if (options.supports && !options.supports.has(def.name)) continue;
    if (family !== "any" && !operator.families.includes(family as TypeFamily)) continue;
    const label =
      family === "temporal" ? (operator.temporalLabel ?? operator.label) : operator.label;
    choices.push({ fn: def.name, label, values: operator.values });
  }
  return choices;
}

/** Which functions to list. */
export interface FunctionQuery extends ListingOptions {
  /** Only functions whose first argument takes a value of this type. */
  type?: BaseType | undefined;
  kind?: FunctionKind | undefined;
  category?: FunctionCategory | undefined;
}

/** The functions that fit a query, such as the aggregates of a number for this data source. */
export function functionsFor(query: FunctionQuery = {}): FunctionDef[] {
  const functions = query.functions ?? builtinFunctions();
  return functions.list().filter((def) => {
    if (query.supports && !query.supports.has(def.name)) return false;
    if (query.kind && def.kind !== query.kind) return false;
    if (query.category && def.category !== query.category) return false;
    if (query.type === undefined) return true;
    const first = def.params[0];
    if (!first) return false;
    return accepts(first.type, query.type);
  });
}

function accepts(param: string, type: BaseType): boolean {
  const family = familyOf(type);
  if (family === "any" || param === "any" || param === "same") return true;
  if (param === "ordered")
    return family === "number" || family === "string" || family === "temporal";
  return param === family;
}
