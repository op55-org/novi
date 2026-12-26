import type { BaseType, StructuredQuery } from "@novi/core";
import type { EditContext } from "./edits.ts";
import { editorFor, type FilterEditor } from "./filters.ts";
import { builtinFunctions } from "./functions/index.ts";
import type {
  FunctionCategory,
  FunctionDef,
  FunctionKind,
  FunctionRegistry,
  OperatorInfo,
} from "./functions/registry.ts";
import { stepEngine } from "./resolve.ts";
import type { FunctionSupport } from "./support.ts";
import { familyOf } from "./types.ts";

/**
 * What the builder may offer: the filter operators for a column's type, and
 * the functions that take a value of a type, limited to what the engine
 * that runs them supports (`listingAt`, for a step of a question).
 */

export interface ListingOptions {
  functions?: FunctionRegistry | undefined;
  /** The functions the engine that will run them has, and of which types; all when absent. */
  supports?: FunctionSupport | undefined;
}

/**
 * What may be offered at a step of `query`: the functions of the engine
 * that runs the step, which is the data source's until the question joins
 * another data source's rows (`stepEngine`).
 */
export function listingAt(
  query: StructuredQuery,
  stage: number,
  context: EditContext,
): ListingOptions {
  const { supports } = stepEngine(query, stage, context.metadata, context);
  return { functions: context.functions, supports };
}

/** A filter operator offered for a column. */
export interface OperatorChoice {
  /** The function it calls: what `buildFilter` takes as the operator. */
  fn: string;
  /** The words between the column and its values, for this column's type. */
  label: string;
  /** How many values follow the column. */
  values: OperatorInfo["values"];
  /**
   * The editor its values need for this column's type (see `FilterEditor`):
   * a date picker for "is" on a date, a period for "is in", a list for
   * "is one of". The input `buildFilter` takes is the one for this editor.
   */
  editor: FilterEditor;
  /**
   * Its place among the operators to list first for this column's type,
   * lowest first (`featuredFirst`). Absent for the others.
   */
  listedAt?: number | undefined;
}

/**
 * The filter operators for a column of `type`, in the registry's order. This
 * is the one place the builder asks what it may offer.
 */
export function operatorsFor(type: BaseType, options: ListingOptions = {}): OperatorChoice[] {
  const family = familyOf(type);
  const functions = options.functions ?? builtinFunctions();
  const choices: OperatorChoice[] = [];
  for (const def of functions.list()) {
    const operator = def.operator;
    if (!operator) continue;
    if (options.supports && !options.supports.has(def.name, type)) continue;
    const editor = editorFor(def, type);
    if (editor === undefined) continue;
    const label =
      family === "temporal" ? (operator.temporalLabel ?? operator.label) : operator.label;
    const listedAt = family === "any" ? undefined : operator.listedAt?.[family];
    choices.push({
      fn: def.name,
      label,
      values: operator.values,
      editor,
      ...(listedAt === undefined ? {} : { listedAt }),
    });
  }
  return choices;
}

/** Operators as a person choosing one reads them: those most used for the type first, then the rest. */
export function featuredFirst(choices: readonly OperatorChoice[]): OperatorChoice[] {
  const place = (choice: OperatorChoice) => choice.listedAt ?? Number.MAX_VALUE;
  return [...choices].sort((a, b) => place(a) - place(b));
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
    if (query.supports && !query.supports.has(def.name, query.type)) return false;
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
