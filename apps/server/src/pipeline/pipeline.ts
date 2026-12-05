import { builtinFunctions, type FunctionRegistry } from "@novi/query";
import { type Dialect, supportedFunctions } from "@novi/sql";
import { ResultCache } from "./cache.ts";
import { Executions } from "./executions.ts";
import { RunGate, type RunLimits, resolveRunLimits } from "./limits.ts";
import { ResultMemory } from "./memory.ts";
import type { RunContext } from "./run.ts";

/**
 * What every run of a server shares: its limits, the places for runs at
 * data sources, the statements executing, the bytes of results held, the
 * result cache, and the hooks extensions add. One per server, made by
 * `createApp` and passed in `Services`.
 */

/**
 * The points between phases where extensions add work, named for the phase
 * they follow. There are none before authorization, and a hook cannot
 * reorder or skip phases: it is called with the run's context and may only
 * read it, or throw to stop the run.
 */
export const HOOK_POINTS = [
  "afterAuthorize",
  "afterPrepare",
  "afterCompile",
  "afterExecute",
  "afterNormalize",
  "afterRecord",
] as const;
export type HookPoint = (typeof HOOK_POINTS)[number];

export type RunHook = (context: Readonly<RunContext>) => void | Promise<void>;

export interface PipelineHooks {
  /** Adds work at a point; hooks at one point run in the order added. */
  add(point: HookPoint, hook: RunHook): void;
  /** Runs the hooks at a point. */
  run(point: HookPoint, context: Readonly<RunContext>): Promise<void>;
}

export interface Pipeline {
  limits: RunLimits;
  gate: RunGate;
  /** Statements executing, which identical ones join. */
  executions: Executions;
  /** Bytes of results held at once. */
  memory: ResultMemory;
  cache: ResultCache;
  hooks: PipelineHooks;
  /** The functions queries may call. */
  functions: FunctionRegistry;
  /** The functions a dialect can run, worked out once per dialect. */
  supported(dialect: Dialect): ReadonlySet<string>;
}

export function createPipeline(limits: Partial<RunLimits> = {}): Pipeline {
  const resolved = resolveRunLimits(limits);
  const functions = builtinFunctions();
  const hooks = new Map<HookPoint, RunHook[]>();
  const supports = new Map<string, ReadonlySet<string>>();
  return {
    limits: resolved,
    gate: new RunGate(resolved),
    executions: new Executions(resolved.maxWaiters),
    memory: new ResultMemory(resolved.heldResultBytes, resolved.queueWaitMs),
    cache: new ResultCache(resolved.cacheBytes),
    functions,
    hooks: {
      add(point, hook) {
        if (!HOOK_POINTS.includes(point)) throw new Error(`There is no hook point "${point}".`);
        hooks.set(point, [...(hooks.get(point) ?? []), hook]);
      },
      async run(point, context) {
        for (const hook of hooks.get(point) ?? []) await hook(context);
      },
    },
    supported(dialect) {
      let set = supports.get(dialect.id);
      if (!set) {
        set = supportedFunctions(dialect, functions);
        supports.set(dialect.id, set);
      }
      return set;
    },
  };
}
