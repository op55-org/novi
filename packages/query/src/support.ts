import type { BaseType } from "@novi/core";

/**
 * The functions a data source can compute, which the listings offer from
 * and `resolve` checks calls against. A set of names is one: every function
 * in it is computed of every value it takes.
 */
export interface FunctionSupport {
  /**
   * Whether it can compute the function `name`: of anything, or, given a
   * type, of a value of that type as its first argument.
   */
  has(name: string, type?: BaseType): boolean;
}

/**
 * The types a data source cannot compute a function of though it has the
 * function, by the function's name: the types of its first argument.
 */
export type WithheldFunctions = Readonly<Record<string, readonly BaseType[]>>;

/** Whether `withheld` keeps the function `name` from values of `type`. */
export const isWithheld = (
  withheld: WithheldFunctions | undefined,
  name: string,
  type: BaseType | undefined,
): boolean =>
  withheld !== undefined &&
  type !== undefined &&
  Object.hasOwn(withheld, name) &&
  withheld[name]?.includes(type) === true;

/** What can be computed by a data source that has the functions `names`, less what it withholds. */
export function functionSupport(
  names: Iterable<string>,
  withheld?: WithheldFunctions | undefined,
): FunctionSupport {
  const all = new Set(names);
  return { has: (name, type) => all.has(name) && !isWithheld(withheld, name, type) };
}
