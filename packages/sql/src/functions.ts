import { novisOwn } from "@novi/core";
import {
  BUILTIN_FUNCTIONS,
  createFunctionRegistry,
  type FunctionDef,
  type FunctionRegistry,
} from "@novi/query";
import type { Dialect, FunctionWriter } from "./dialect.ts";

/**
 * Functions of the expression language with their SQL. A function is added
 * with one registration that carries both halves: the definition `resolve`
 * checks calls against (`FunctionDef` of `@novi/query`), and the SQL each
 * dialect writes for it. The built-in set is registered the same way, with
 * its SQL in the dialects (`Dialect.functions`), which also write any
 * function they know better than its registration.
 *
 * A dialect can run a function when it has a writer for it, from the
 * dialect or the registration, or when the function's expansion uses only
 * functions it can run (`supportedFunctions`); the builder offers only those.
 */

/** A function's definition and the SQL dialects write for it, keyed by dialect id. */
export interface SqlFunction {
  definition: FunctionDef;
  writers?: Readonly<Record<string, FunctionWriter>> | undefined;
}

/** A definition registered with its writers: what `registerFunction` stores. */
interface WrittenDef extends FunctionDef {
  readonly writers: Readonly<Record<string, FunctionWriter>>;
}

const hasWriters = (def: FunctionDef): def is WrittenDef =>
  "writers" in def && typeof def.writers === "object" && def.writers !== null;

/**
 * The writer a dialect uses for a function: the dialect's own, else the one
 * the function was registered with for that dialect; none when it has
 * neither (the function's expansion, if any, is written instead).
 */
export function writerFor(def: FunctionDef, dialect: Dialect): FunctionWriter | undefined {
  if (Object.hasOwn(dialect.functions, def.name)) return dialect.functions[def.name];
  if (hasWriters(def) && Object.hasOwn(def.writers, dialect.id)) return def.writers[dialect.id];
  return undefined;
}

const written = (fn: SqlFunction): WrittenDef => ({
  ...fn.definition,
  writers: { ...(fn.writers ?? {}) },
});

/** Adds a function with its writers to a registry. A name another function has is a programming error. */
export function registerFunction(registry: FunctionRegistry, fn: SqlFunction): void {
  registry.register(written(fn));
}

/**
 * A registry of the built-in functions and `extensions`, each added by
 * `registerFunction`. Pass it to `resolve` (and so to the compiler) and to
 * `supportedFunctions`.
 */
export function createFunctions(extensions: readonly SqlFunction[] = []): FunctionRegistry {
  const own = novisOwn(BUILTIN_FUNCTIONS.map((definition) => written({ definition })));
  const registry = createFunctionRegistry(own);
  for (const extension of new Set(extensions)) registerFunction(registry, extension);
  return registry;
}
