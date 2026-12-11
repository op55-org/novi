import type { StructuredQuery, WeekStart } from "@novi/core";
import { isNoviError } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { expect } from "vitest";
import {
  type CompiledQuery,
  type CompileOptions,
  compile,
  type Dialect,
  supportedFunctions,
} from "../src/index.ts";
import { type Engine, expectAgreed, run, tidy, type Value } from "./engines.ts";
import { type EngineId, metadataFor } from "./fixtures.ts";

/** Compiling and running fixture queries on every engine. */

export interface RunOptions extends Partial<CompileOptions> {
  reportTimeZone?: string;
  sourceTimeZone?: string;
  weekStart?: WeekStart;
}

export function compileFor(
  engine: Engine,
  query: StructuredQuery,
  options: RunOptions = {},
): CompiledQuery {
  const resolved = resolve(query, metadataFor(engine.id));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, engine.dialect, {
    reportTimeZone: "UTC",
    weekStart: 1,
    ...options,
  });
}

/**
 * Runs a query built for each engine; returns each engine's decoded rows,
 * by its name (two engines may share a dialect's id, as PGlite and the
 * PostgreSQL server do).
 */
export async function runOn(
  engines: readonly Engine[],
  build: (engine: EngineId) => StructuredQuery,
  options: RunOptions = {},
): Promise<Map<string, Value[][]>> {
  const results = new Map<string, Value[][]>();
  for (const engine of engines) {
    const compiled = compileFor(engine, build(engine.id), options);
    const rows = await run(engine, compiled.request, compiled.decoding, {
      reportTimeZone: options.reportTimeZone ?? "UTC",
      sourceTimeZone: options.sourceTimeZone ?? "UTC",
    });
    results.set(engine.name, tidy(rows));
  }
  return results;
}

/**
 * Runs a query on each engine, holds the rows the same on every engine
 * (`expectAgreed`, with the engines of other blocks too), and returns them.
 */
export async function everywhere(
  engines: readonly Engine[],
  build: (engine: EngineId) => StructuredQuery,
  options: RunOptions = {},
): Promise<Value[][]> {
  const results = await runOn(engines, build, options);
  const [first, ...rest] = engines;
  if (first === undefined) return [];
  const rows = results.get(first.name) ?? [];
  for (const engine of rest) {
    expect({ engine: engine.name, rows: results.get(engine.name) }).toEqual({
      engine: engine.name,
      rows,
    });
  }
  expectAgreed(first, rows);
  return rows;
}

/** Whether a dialect can run a function (natively or through its expansion). */
export function supports(engine: Engine, fn: string): boolean {
  return supportedFunctions(engine.dialect, builtinFunctions()).has(fn);
}

export const utc = (text: string): number => Date.parse(text);

/**
 * Whether a dialect binds an exact number written as `text` (`"bound"`), or
 * the message it refuses it with: its exact values change no number.
 */
export function bindsOrRefuses(dialect: Dialect, text: string): string {
  try {
    dialect.bind(1, text, "exact");
    return "bound";
  } catch (error) {
    return isNoviError(error) ? error.message : String(error);
  }
}

/**
 * Holds a dialect's exact numbers to `cases`: each text and `"bound"`, or
 * what the message refusing it names (its limit).
 */
export function expectBinding(dialect: Dialect, cases: readonly [string, string][]): void {
  for (const [text, expected] of cases) {
    const outcome = bindsOrRefuses(dialect, text);
    expect({ text, outcome }).toEqual({
      text,
      outcome: expected === "bound" ? "bound" : expect.stringContaining(expected),
    });
  }
}
