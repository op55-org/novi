import type { BaseType, Json, TypeFamily } from "@novi/core";
import type { z } from "zod";
import type { ResolvedCall, ResolvedExpr } from "../resolved.ts";

/**
 * The function registry: every operator, function, and aggregate of the
 * expression language, with its signature. `resolve` checks calls against
 * it and types them; `@novi/sql` writes each one per dialect, or writes its
 * expansion into other functions where a dialect has no SQL of its own.
 */

/**
 * A scalar function reads one row; an aggregate summarizes the rows of a
 * group. Window functions (a running total, a rank) are not supported.
 */
export type FunctionKind = "scalar" | "aggregate";

export type FunctionCategory =
  | "comparison"
  | "logic"
  | "text"
  | "math"
  | "conditional"
  | "time"
  | "binning"
  | "aggregate"
  | "cast";

/**
 * What an argument accepts:
 *
 * | Type | Accepts |
 * | --- | --- |
 * | `any` | Any value. |
 * | `number`, `string`, `boolean`, `temporal` | A value of that family. |
 * | `ordered` | A number, text, or time. |
 * | `same` | A value of the first argument's family. |
 *
 * A missing value (a null literal) fits every type. The arguments of `same`
 * parameters and the first argument must have one type they all fit
 * (`commonType`): `coalesce(null, 1, 'x')` is refused, not left to the
 * database.
 */
export type ParamType = "any" | "number" | "string" | "boolean" | "temporal" | "ordered" | "same";

export interface ParamDef {
  name: string;
  type: ParamType;
  /** May be left out. Only trailing parameters are optional. */
  optional?: boolean | undefined;
  /** Repeats any number of times (at least `minRepeat`). Only the last parameter. */
  variadic?: boolean | undefined;
  minRepeat?: number | undefined;
  /** Must be a constant (a literal), such as a bin width or a pattern given as text. */
  literal?: boolean | undefined;
}

/**
 * How the result type follows from the arguments: a fixed type, the first
 * argument's type, the common type of all arguments, or a function.
 */
export type ReturnRule = BaseType | "same" | "common" | ((call: CallInfo) => BaseType);

/**
 * When a function's result is missing, on every engine:
 *
 * | Rule | Missing |
 * | --- | --- |
 * | `any` | When any argument is missing (and where the description says, such as dividing by zero). |
 * | `all` | Only when every argument is missing (`coalesce`). |
 * | `never` | Never: conditions are true or false (false for a missing value, true for its negation), counts are numbers. |
 * | `no-values` | For an aggregate: when its group has no value present. |
 * | `described` | As the description says (`case`: when no condition holds and there is no value for that). |
 */
export type MissingRule = "any" | "all" | "never" | "no-values" | "described";

/** A call being checked: its resolved arguments and its options. */
export interface CallInfo {
  args: readonly ResolvedExpr[];
  options: Record<string, Json>;
}

/** Builds resolved expressions for an expansion, typed through the registry. */
export interface ExpansionBuilder {
  call(name: string, args: ResolvedExpr[], options?: Record<string, Json>): ResolvedExpr;
  literal(value: string | number | boolean | null): ResolvedExpr;
}

/** How a function appears as a filter operator in the builder. */
export interface OperatorInfo {
  /** The families of column it applies to. */
  families: readonly TypeFamily[];
  /** The words between the column and the value: "is", "contains", "is less than". */
  label: string;
  /** Words for a time column, when they differ ("is before"). */
  temporalLabel?: string | undefined;
  /** How many values follow the column: none, one, two, or a list. */
  values: "none" | "one" | "two" | "list";
}

export interface FunctionDef {
  /** Its name in expressions (`sum`, `contains`, `=`). */
  name: string;
  kind: FunctionKind;
  category: FunctionCategory;
  /** What people see: "Sum", "Contains". */
  displayName: string;
  description: string;
  params: readonly ParamDef[];
  /** The options it takes, checked when resolving. Absent: it takes none. */
  options?: z.ZodType<Record<string, Json>> | undefined;
  returns: ReturnRule;
  /** Arguments whose values the result might reveal, including part of a value.
   * Assume all unless the function rules some out. */
  valueArguments?: "all" | "none" | ((call: CallInfo) => readonly number[]);
  /**
   * Set where it asks only whether its argument is there (a count, a test for
   * missing), so a column of no one kind can be given to it. Anything else
   * computes from its arguments, and refuses such a column.
   */
  presence?: true;
  /** When its result is missing. */
  missing: MissingRule;
  /** A further check of the arguments and options; returns what is wrong. */
  check?: ((call: CallInfo) => string | undefined) | undefined;
  /**
   * The same computation in other functions, written where a dialect has no
   * SQL of its own for this one. `expandsTo` lists the functions it uses.
   */
  expand?: ((call: ResolvedCall, build: ExpansionBuilder) => ResolvedExpr) | undefined;
  expandsTo?: readonly string[] | undefined;
  /** Set for functions the builder offers as filter operators. */
  operator?: OperatorInfo | undefined;
  /**
   * For an aggregate: whether its value over several groups together is the
   * sum of their values (a sum or a count, not an average or a distinct
   * count). Totals are drawn only for such measures.
   */
  additive?: boolean | undefined;
  /**
   * The words for a call, given the words for its arguments: "Sum of Total",
   * "Created at: Month". Without it a call reads `Name(a, b)`.
   */
  format?: ((args: readonly string[], options: Record<string, Json>) => string) | undefined;
}

/** The functions an expression may call. An instance, so tests and plugins can make their own. */
export interface FunctionRegistry {
  get(name: string): FunctionDef | undefined;
  list(): FunctionDef[];
  /** Adds a function. Throws when the name is taken: that is a programming error. */
  register(def: FunctionDef): void;
}

/** A registry holding `definitions` (the built-in set by default; see `BUILTIN_FUNCTIONS`). */
export function createFunctionRegistry(definitions: readonly FunctionDef[]): FunctionRegistry {
  const byName = new Map<string, FunctionDef>();
  const registry: FunctionRegistry = {
    get: (name) => byName.get(name),
    list: () => [...byName.values()],
    register(def) {
      if (byName.has(def.name))
        throw new Error(`The function "${def.name}" is already registered.`);
      byName.set(def.name, def);
    },
  };
  for (const def of definitions) registry.register(def);
  return registry;
}

/** The fewest and most arguments a function takes (`Infinity` for variadic ones). */
export function arity(def: FunctionDef): { min: number; max: number } {
  let min = 0;
  let max = 0;
  for (const param of def.params) {
    if (param.variadic) {
      min += param.minRepeat ?? 0;
      max = Number.POSITIVE_INFINITY;
    } else {
      max += 1;
      if (!param.optional) min += 1;
    }
  }
  return { min, max };
}

/** The parameter an argument at `index` is checked against. */
export function paramAt(def: FunctionDef, index: number): ParamDef | undefined {
  const last = def.params[def.params.length - 1];
  if (index < def.params.length) return def.params[index];
  return last?.variadic ? last : undefined;
}
