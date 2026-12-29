import type { BaseType, Json, TextDeparture, TypeFamily } from "@novi/core";
import type { z } from "zod";
import type { ResolvedCall, ResolvedExpr } from "../resolved.ts";
import { FORMULA_WORDS, formulaKey, formulaName } from "./formula-name.ts";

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
  /**
   * For each family, its place among the operators the builder lists first,
   * lowest first; the others follow in the registry's order.
   */
  listedAt?: Readonly<Partial<Record<TypeFamily, number>>> | undefined;
}

/**
 * What a function does with a double that is no number a person can read: an
 * infinity, or not a number. Novi reads such a value as missing, once, where
 * it is used, so the compiler must know which results may be one.
 */
export interface NonFiniteRule {
  /**
   * Whether its writers are given such a value as it is, because the
   * function carries it on to its result (arithmetic, a sum) or only counts
   * it. When false it is made missing before the function reads it, as a
   * comparison, a text, or a choice between values needs.
   */
  reads: boolean;
  /**
   * Whether its result, where it is a double, may be one. For a scalar,
   * although every argument is finite: past the largest double, on an
   * engine whose arithmetic gives infinity there. For an aggregate, on
   * every engine: carried on from a row, or made by a total past the range.
   * `of-doubles` where only a double among its arguments can lead to one,
   * so an average of whole numbers is known to be finite.
   */
  makes: boolean | "of-doubles";
  /**
   * For a scalar that `reads` them: the arguments, by position, from which
   * one passes to the result. Every argument when absent.
   */
  carries?: readonly number[] | undefined;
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
  /**
   * Set where its writers are given a time no result shows, which reads as
   * blank, as it is kept: they make its test themselves (`Compiled.present`
   * of `@novi/sql`), as a comparison does beside its bounds so an index
   * still serves it, or compute from it as from any other. Without it such
   * a time is made missing before the call.
   */
  takesBlankTimes?: true;
  /**
   * Set where no value of a column given to it as it is makes the engine
   * fail: a count, a smallest, a comparison with a constant; not a sum,
   * which can overflow, or a conversion. The compiler may then compute it
   * for a row that a filter would have dropped. Without it, it never does.
   */
  neverFails?: true;
  /**
   * Arguments that are conditions it only tells holding from not holding, as
   * `and` and `case` do, so a missing one may be handed to its writers as
   * it is. A condition given anywhere else is made true or false first.
   */
  conditionArguments?: "all" | ((call: CallInfo) => readonly number[]) | undefined;
  /** When its result is missing. */
  missing: MissingRule;
  /**
   * Set where the same arguments can give another value each time it is asked
   * (the time now, a random number): no answer that calls it is kept for as
   * long as its data stays the same.
   */
  unsteady?: true;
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
   * count). For a scalar: whether its result is such a measure when all its
   * arguments are (a sum or a difference of them). Totals are drawn only
   * for such measures.
   */
  additive?: boolean | undefined;
  /**
   * For an aggregate: the one that gives its value over several groups from
   * their values (`sum` for a count), where there is one.
   */
  mergedBy?: "sum" | "min" | "max" | undefined;
  /**
   * For an aggregate: whether counting a row more than once changes its
   * value (a sum, an average; not a minimum or a distinct count). A join
   * that repeats rows warns of the summaries it changes; one whose
   * aggregate does not say may be changed, and the warning says so.
   */
  changedByRepeats?: boolean | undefined;
  /**
   * For an aggregate: whether its value is an amount of the kind its first
   * argument is (a sum or a median of prices is a price, a count of them is
   * not), so it keeps that column's meaning and format.
   */
  keepsMeaning?: boolean | undefined;
  /**
   * For an aggregate of the rows where a condition holds: that condition's
   * position among its arguments. The rows behind its value are those rows.
   */
  rowsWhere?: number | undefined;
  /**
   * For an aggregate that may be called with no argument: what the builder
   * calls it then ("Count of rows"). Without it the builder offers the
   * aggregate over a column only.
   */
  ofRows?: string | undefined;
  /**
   * For an aggregate: its place among the summaries the builder lists
   * first, lowest first; the others follow in the registry's order.
   */
  listedAt?: number | undefined;
  /**
   * What it does with doubles that are not finite. Without it Novi assumes
   * nothing: every argument is made finite or missing before the call, and
   * a double it gives is made missing where it is not finite.
   */
  nonFinite?: NonFiniteRule | undefined;
  /**
   * Which of the shared rules for text its answer depends on, asked of each
   * call. A filter runs at a data source, rather than where data sources
   * are combined, only when both judge its text alike. Without it a call
   * that reads text is taken to depend on all of them.
   */
  textRules?: ((call: CallInfo) => readonly TextDeparture[]) | undefined;
  /**
   * How much it reads of a time stored finer than a microsecond, which data
   * sources that are combined cannot hand to each other:
   *
   * | Value | It |
   * | --- | --- |
   * | `presence` | Asks only whether the value is missing |
   * | `microsecond` | Answers alike for the time floored to a microsecond |
   * | `constants` | Answers so where it compares one value with constants |
   *
   * Without it every digit counts.
   */
  timeDetail?: "presence" | "microsecond" | "constants" | undefined;
  /**
   * For a time function: whether it reads its times as instants or as the
   * report zone's readings of them, so a stored time it repeats is worth
   * converting once. Without it the function is given the column as it is.
   */
  readsInstants?: boolean | undefined;
  /**
   * Whether it computes its operands in turn, two at a time (`a + b + c` is
   * `(a + b) + c`), so writers are given pairs.
   */
  pairwise?: boolean | undefined;
  /**
   * The words for a call, given the words for its arguments: "Sum of Total",
   * "Created at: Month". Without it a call reads `Name(a, b)`.
   */
  format?: ((args: readonly string[], options: Record<string, Json>) => string) | undefined;
  /**
   * Whether `format` puts words or a sign between the arguments ("Total +
   * Tax"), so that one such call inside another is bracketed.
   */
  infix?: boolean | undefined;
}

/** The functions an expression may call. An instance, so tests and plugins can make their own. */
export interface FunctionRegistry {
  get(name: string): FunctionDef | undefined;
  list(): FunctionDef[];
  /**
   * Adds a function. Throws when another has its name, or the name formulas
   * call it by (`formulaName`, in any case): that is a programming error.
   */
  register(def: FunctionDef): void;
}

/** A registry holding `definitions`, each once however often it is given (Novi's own are `BUILTIN_FUNCTIONS`). */
export function createFunctionRegistry(definitions: readonly FunctionDef[]): FunctionRegistry {
  const byName = new Map<string, FunctionDef>();
  /** By the names formulas call them by. */
  const inFormulas = new Map<string, FunctionDef>();
  const registry: FunctionRegistry = {
    get: (name) => byName.get(name),
    list: () => [...byName.values()],
    register(def) {
      const refused = (why: string) =>
        new Error(`The function “${def.name}” (${def.displayName}) cannot be added: ${why}`);
      const same = byName.get(def.name);
      if (same !== undefined) {
        throw refused(`“${same.displayName}” has that name already. Give it another.`);
      }
      const key = formulaKey(def);
      if (key === "") {
        throw refused("formulas have no name for it. Name it in letters, digits, and hyphens.");
      }
      if (FORMULA_WORDS.has(key)) {
        throw refused(`“${key}” has a meaning of its own in formulas. Give it another name.`);
      }
      const other = inFormulas.get(key);
      if (other !== undefined) {
        throw refused(
          `formulas call it ${formulaName(def)}(…), and “${other.name}” (${other.displayName}) by that name already. Give it another.`,
        );
      }
      byName.set(def.name, def);
      inFormulas.set(key, def);
    },
  };
  for (const def of new Set(definitions)) registry.register(def);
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
