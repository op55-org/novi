import { builtinFunctions, type FunctionRegistry } from "@novi/query";
import { type Dialect, supportedFunctions } from "@novi/sql";
import { ResultCache } from "./cache.ts";
import { Executions } from "./executions.ts";
import type { HookResults, HookViews } from "./hooks.ts";
import { RunGate, type RunLimits, resolveRunLimits } from "./limits.ts";
import { ResultMemory } from "./memory.ts";
import { Stops } from "./stops.ts";

/**
 * What every run of a server shares: its limits, the places for runs at
 * data sources, the statements executing, the stops sent to engines, the
 * bytes of results held, the result cache, and the hooks extensions add. One per server, made by
 * `createApp` and passed in `Services`.
 */

/**
 * The points between phases where extensions add work, named for the phase
 * they follow. There are none before authorization, and a hook cannot
 * reorder or skip phases: it is called with a view of the run made for its
 * point (`hooks.ts`), frozen all the way down, and may return only what its
 * point allows it to change, or throw to stop the run.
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

/** A hook at point `P`: it reads that point's view and returns what it may change there. */
export type RunHook<P extends HookPoint> = (
  view: HookViews[P],
) => HookResults[P] | undefined | Promise<HookResults[P] | undefined>;

export interface PipelineHooks {
  /** Adds work at a point; hooks at one point run in the order added. */
  add<P extends HookPoint>(point: P, hook: RunHook<P>): void;
  /** Runs the hooks at a point with its view; returns what each returned, in order. */
  run<P extends HookPoint>(point: P, view: HookViews[P]): Promise<unknown[]>;
}

export interface Pipeline {
  limits: RunLimits;
  gate: RunGate;
  /** Statements executing, which identical ones join. */
  executions: Executions;
  /** Stops sent to engines, and those not confirmed. */
  stops: Stops;
  /** Bytes of results held at once. */
  memory: ResultMemory;
  cache: ResultCache;
  hooks: PipelineHooks;
  /** The functions queries may call. */
  functions: FunctionRegistry;
  /** The functions a dialect can run, worked out once per dialect. */
  supported(dialect: Dialect): ReadonlySet<string>;
}

/** A hook of any point, as stored: each is only ever called with its own point's view. */
type AnyHook = (view: unknown) => unknown;

export function createPipeline(limits: Partial<RunLimits> = {}): Pipeline {
  const resolved = resolveRunLimits(limits);
  const functions = builtinFunctions();
  const hooks = new Map<HookPoint, AnyHook[]>();
  const supports = new Map<string, ReadonlySet<string>>();
  return {
    limits: resolved,
    gate: new RunGate(resolved),
    executions: new Executions(resolved.maxWaiters),
    stops: new Stops(),
    memory: new ResultMemory(resolved.heldResultBytes, resolved.queueWaitMs),
    cache: new ResultCache(resolved.cacheBytes),
    functions,
    hooks: {
      add(point, hook) {
        if (!HOOK_POINTS.includes(point)) throw new Error(`There is no hook point "${point}".`);
        hooks.set(point, [...(hooks.get(point) ?? []), hook as unknown as AnyHook]);
      },
      async run(point, view) {
        const results: unknown[] = [];
        for (const hook of hooks.get(point) ?? []) results.push(await hook(view));
        return results;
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
