import type { BaseType } from "@novi/core";
import type { FunctionRegistry, FunctionSupport } from "@novi/query";
import { createFunctions, type Dialect, dialectSupport } from "@novi/sql";
import type { Database } from "../db/database.ts";
import type { Signals } from "../db/signals.ts";
import type { Membership } from "../jobs/servers.ts";
import type { Clock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";
import type { SecretBox } from "../platform/secret-box.ts";
import type { StopStep } from "../platform/stopping.ts";
import { MemoryResultStore, type ResultStore } from "./cache.ts";
import { Claims } from "./claims.ts";
import { CombiningPlaces } from "./combining-places.ts";
import { Executions } from "./executions.ts";
import type { HookResults, HookViews } from "./hooks.ts";
import { LimitChanges } from "./limit-changes.ts";
import { RunGate, type RunLimits, resolveRunLimits } from "./limits.ts";
import { ResultMemory } from "./memory.ts";
import { LocalPlaces, type Places, SharedPlaces } from "./shares.ts";
import { Stops } from "./stops.ts";
import { DatabaseResultStore, TieredResultStore } from "./store.ts";
import { PrepareTurns } from "./turns.ts";

/**
 * What every run of a server shares: its limits, the places for runs at
 * data sources, the statements executing, the stops sent to engines, the
 * bytes of results held, where results are kept, and the hooks extensions
 * add. One per server, made by `createApp` and passed in `Services`.
 *
 * Alone (embedded mode), a server divides each source's limit with no one,
 * keeps results in its memory, and shares executions among its own runs.
 * With others on one PostgreSQL database (`SharedDeps`), it divides each
 * source's limit with the servers that are up (`shares.ts`), claims the
 * statements it runs so no other server runs them again (`claims.ts`), and
 * keeps results in the database for every server, the small ones also in
 * its memory (`store.ts`).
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

/** The functions a dialect can run, as a data source's description says them. */
export function functionsOf(
  pipeline: Pick<Pipeline, "functions" | "supported">,
  dialect: Dialect,
): { functions: string[]; functionsWithheld?: Record<string, BaseType[]> } {
  const support = pipeline.supported(dialect);
  const names = pipeline.functions
    .list()
    .map((def) => def.name)
    .filter((name) => support.has(name))
    .sort();
  const withheld = Object.entries(dialect.withheld ?? {})
    .filter(([name]) => support.has(name))
    .map(([name, types]): [string, BaseType[]] => [name, [...types]]);
  return {
    functions: names,
    ...(withheld.length > 0 ? { functionsWithheld: Object.fromEntries(withheld) } : {}),
  };
}

export interface Pipeline {
  limits: RunLimits;
  /** Each person's turns to prepare runs, before they take a place (`turns.ts`). */
  turns: PrepareTurns;
  gate: RunGate;
  /** Coordinates edits of a source's statement limit before the save commits. */
  limitChanges: LimitChanges;
  /** Statements executing on this server, which identical ones join. */
  executions: Executions;
  /** Statements claimed across servers; null for a server alone. */
  claims: Claims | null;
  /** Stops sent to engines, and those not confirmed. */
  stops: Stops;
  /** Bytes of results held at once. */
  memory: ResultMemory;
  /** The steps that combine data sources this server runs at once. */
  combining: CombiningPlaces;
  /** Where results are kept for later runs. */
  cache: ResultStore;
  /** Aborted when the server stops: work no request waits for (refreshing a cached result) ends with it. */
  lifetime: AbortSignal;
  /** Cache keys this server is computing again before they expire, so each is computed once. */
  refreshing: Set<string>;
  hooks: PipelineHooks;
  /** The functions queries may call. */
  functions: FunctionRegistry;
  /** The functions a dialect can run, and of which types, worked out once per dialect. */
  supported(dialect: Dialect): FunctionSupport;
  /**
   * Cancels everything this server runs, at once: runs (and their waits for
   * a place, for memory, or for another server's statement), downloads,
   * and background work, so every stream of theirs ends. Runs that arrive
   * later are refused. Safe to call more than once.
   */
  cancel(): void;
  /**
   * Cancels (if not done yet), then gives back what this server holds for
   * others: its claims, then its places once its statements have ended (at
   * most `STOP_DRAIN_MS`).
   */
  stop(step?: StopStep): Promise<void>;
}

/** What a server needs to share runs with the other servers on its database. */
export interface SharedDeps {
  db: Database;
  membership: Membership;
  signals: Signals;
  secrets: SecretBox;
  logger: Logger;
  clock: Clock;
  /** A source's statement limit: its own setting, else its engine's default. */
  limitOf(engine: string, statementLimit: number | null): number;
}

/** A hook of any point, as stored: each is only ever called with its own point's view. */
type AnyHook = (view: unknown) => unknown;

/** How long a stopping server waits for its cancelled statements to end before it gives back their places, in milliseconds. */
export const STOP_DRAIN_MS = 3_000;

/** Results in memory are at most this share of the memory tier when a shared store is behind it. */
const SMALL_SHARE = 16;

/**
 * A server's pipeline: its limits, what it shares with other servers (null
 * for one alone), the functions queries may call, Novi's own when absent,
 * and the heap its limits must fit, as large as they need when absent.
 */
export function createPipeline(
  limits: Partial<RunLimits> = {},
  shared: SharedDeps | null = null,
  functions: FunctionRegistry = createFunctions(),
  heapBytes?: number,
): Pipeline {
  const resolved = resolveRunLimits(limits, heapBytes);
  const hooks = new Map<HookPoint, AnyHook[]>();
  const supports = new Map<string, FunctionSupport>();
  const lifetime = new AbortController();
  let places: Places;
  let claims: Claims | null = null;
  let cache: ResultStore;
  if (shared === null) {
    places = new LocalPlaces(resolved.maintenancePerSource);
    cache = new MemoryResultStore(resolved.cacheBytes);
  } else {
    places = new SharedPlaces({ ...shared, maintenancePerSource: resolved.maintenancePerSource });
    claims = new Claims(shared);
    cache = new TieredResultStore(
      new MemoryResultStore(resolved.cacheBytes, resolved.cacheBytes / SMALL_SHARE),
      new DatabaseResultStore({
        ...shared,
        maxBytes: resolved.sharedCacheBytes,
        codecBytes: resolved.maxResultBytes,
      }),
    );
  }
  const gate = new RunGate(resolved, places, shared ? () => shared.membership.current : undefined);
  const limitChanges = new LimitChanges(gate, shared);
  const executions = new Executions(resolved.maxWaiters);
  const cancel = () => {
    lifetime.abort();
    executions.cancelAll();
  };
  return {
    limits: resolved,
    turns: new PrepareTurns(resolved, lifetime.signal),
    gate,
    limitChanges,
    executions,
    claims,
    stops: new Stops(),
    memory: new ResultMemory(
      resolved.heldResultBytes,
      resolved.queueWaitMs,
      resolved.resultGrantBytes,
    ),
    combining: new CombiningPlaces(resolved),
    cache,
    lifetime: lifetime.signal,
    refreshing: new Set(),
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
      let support = supports.get(dialect.id);
      if (!support) {
        support = dialectSupport(dialect, functions);
        supports.set(dialect.id, support);
      }
      return support;
    },
    cancel,
    async stop(step) {
      cancel();
      // Its statements are cancelled; their places are given back once they have ended.
      step?.("source limit changes");
      await limitChanges.stop();
      step?.("shared statement claims");
      await claims?.stop();
      step?.("source places");
      await places.stop(STOP_DRAIN_MS);
      step?.("result cache");
      await cache.stop();
    },
  };
}
