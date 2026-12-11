import type { StructuredQuery, WeekStart } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { expect } from "vitest";
import {
  type CompiledQuery,
  type CompileOptions,
  compile,
  supportedFunctions,
} from "../src/index.ts";
import { type Engine, run, tidy, type Value } from "./engines.ts";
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

/** Runs a query on every engine, checks they agree, and returns the rows. */
export async function everywhere(
  engines: readonly Engine[],
  build: (engine: EngineId) => StructuredQuery,
  options: RunOptions = {},
): Promise<Value[][]> {
  const results = await runOn(engines, build, options);
  const [first, ...rest] = [...results.entries()];
  for (const [id, rows] of rest) {
    expect({ engine: id, rows }).toEqual({ engine: id, rows: first?.[1] });
  }
  return first?.[1] ?? [];
}

/** Whether a dialect can run a function (natively or through its expansion). */
export function supports(engine: Engine, fn: string): boolean {
  return supportedFunctions(engine.dialect, builtinFunctions()).has(fn);
}

export const utc = (text: string): number => Date.parse(text);
