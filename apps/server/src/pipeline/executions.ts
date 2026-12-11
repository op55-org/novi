import { stoppedError } from "@novi/connectors";
import { NoviError, type RunState } from "@novi/core";
import type { CachedResult } from "./cache.ts";
import type { MemoryHold } from "./memory.ts";

/**
 * Statements running on this server, by cache key, so that identical ones
 * run once: a run whose statement is already executing waits for that
 * execution instead of starting another, whichever request started it.
 *
 * - The key separates people whose rows differ (it holds each row policy as
 *   applied), and every run is authorized before it gets here, so joining
 *   gives nobody rows they could not read.
 * - Joining takes no place in the run gate: the gate counts executions, not
 *   the runs waiting on one. At most `maxWaiters` runs wait on one.
 * - Each waiter leaves on its own: when its client goes away, or its own
 *   time is up. The execution is cancelled when its last waiter leaves,
 *   unless it said what to do instead (`whenIdle`: runs on other servers
 *   may be waiting on it). A run arriving once it was cancelled starts
 *   another. It runs within the time of the run that started it.
 * - A finished execution leaves the registry at once: later runs read the
 *   cache, if the source has one, or execute again.
 * - **Whose execution it is.** It runs as the run that started it (its
 *   person, its time). A refusal about that run rather than the statement
 *   (`OwnRefusal`: its person's limit, its server's memory, its server not
 *   current, its own wait for a turn) ends that run alone, and the
 *   execution passes to the next run waiting on it, which starts it as
 *   itself. Only what the statement did (it failed, its source refused it)
 *   reaches every waiter.
 */

/**
 * A refusal of one run for a reason of its own, not of its statement: the
 * run gets `refusal`, and the runs sharing its execution go on without it.
 */
export class OwnRefusal extends Error {
  readonly refusal: NoviError;

  constructor(refusal: NoviError) {
    super(refusal.message);
    this.name = "OwnRefusal";
    this.refusal = refusal;
  }
}

/** What an execution hands its waiters: the result, and the memory it holds. */
export interface Executed {
  result: CachedResult;
  /** Released once every waiter has given back its share; absent when nothing is held (a cache hit). */
  hold?: MemoryHold | undefined;
  /** Whether the result was read from where results are kept rather than computed for it. */
  fromCache?: boolean | undefined;
}

/** What a waiter gets: the result, whether it joined another's execution, and its share to give back. */
export interface Joined {
  result: CachedResult;
  joined: boolean;
  /** Whether the result was read from where results are kept rather than computed for it. */
  fromCache: boolean;
  /** Gives back this waiter's share of the result's memory, once it has been written. */
  release(): void;
}

/** What starting an execution gives it. */
export interface ExecutionControl {
  /** Aborted when its last waiter has left (or when `whenIdle`'s handler cancels it). */
  signal: AbortSignal;
  /** Tells the waiters what it is doing, for their heartbeats. */
  setState(state: RunState): void;
  /**
   * Replaces cancelling at once when the last waiter leaves: `handler` is
   * called then instead, and cancels when it decides to. `rejoined` aborts
   * if a run joins again before it has.
   */
  whenIdle(handler: (idle: { cancel(): void; rejoined: AbortSignal }) => void): void;
  /**
   * Says it waited for a place at its data source from `from` to `to`
   * (`Date.now()` milliseconds). That wait counts against no run's time:
   * each run waiting on it has its deadline moved by the part of the wait
   * it was here for. The run it runs as moves its own deadline; its time
   * limit here moves with it.
   */
  waitedForPlace(from: number, to: number): void;
}

/** A run waiting on an execution. */
export interface Waiter {
  /** Its client going away: it leaves with `query-cancelled`. */
  signal: AbortSignal;
  /** When its own time is up, as `Date.now()` milliseconds: it leaves with `query-timeout`. */
  deadline: number;
  /** Told what the execution is doing, at once and on each change. */
  onState?: ((state: RunState) => void) | undefined;
  /** Told that its deadline moved later by `ms` (`ExecutionControl.waitedForPlace`). */
  onMoved?: ((ms: number) => void) | undefined;
}

interface Entry {
  controller: AbortController;
  state: RunState;
  /** Every run waiting on it, the one whose start is running among them while it is here. */
  waiters: Set<Registered>;
  /** The run it runs as. */
  starter: Registered | null;
  idle?: ((idle: { cancel(): void; rejoined: AbortSignal }) => void) | undefined;
  /** Aborted when a run joins while the idle handler decides. */
  rejoin?: AbortController | undefined;
}

interface Registered {
  onState?: ((state: RunState) => void) | undefined;
  resolve(joined: Joined): void;
  reject(error: unknown): void;
  /** Whether it shares another run's execution; false for the run the execution runs as. */
  joined: boolean;
  /** How this run would start the execution as itself. */
  start: (control: ExecutionControl) => Promise<Executed>;
  /** When it joined, as `Date.now()` milliseconds. */
  joinedAt: number;
  /** Moves its time limit here later by `ms`. */
  postpone(ms: number): void;
  onMoved?: ((ms: number) => void) | undefined;
  cleanup(): void;
}

export class Executions {
  readonly #maxWaiters: number;
  readonly #entries = new Map<string, Entry>();

  constructor(maxWaiters: number) {
    this.#maxWaiters = maxWaiters;
  }

  /** How many runs wait on the execution of `key`; 0 when none runs. */
  waiting(key: string): number {
    return this.#entries.get(key)?.waiters.size ?? 0;
  }

  /** How many executions are running. */
  get size(): number {
    return this.#entries.size;
  }

  /** Cancels every execution, as when the server stops: their waiters get `query-cancelled`. */
  cancelAll(): void {
    for (const entry of this.#entries.values()) entry.controller.abort();
  }

  /** How many runs wait on executions, all together. */
  get waiters(): number {
    let count = 0;
    for (const entry of this.#entries.values()) count += entry.waiters.size;
    return count;
  }

  /**
   * Waits for the execution of `key`, starting it with `start` when none is
   * running. Rejects with the execution's error, or with this waiter's own
   * cancellation or time limit.
   */
  join(
    key: string,
    waiter: Waiter,
    start: (control: ExecutionControl) => Promise<Executed>,
  ): Promise<Joined> {
    if (waiter.signal.aborted) return Promise.reject(stoppedError("cancelled"));
    let entry = this.#entries.get(key);
    // One cancelled once its last waiter left is ending: a newcomer starts another.
    if (entry?.controller.signal.aborted) entry = undefined;
    let starts = false;
    if (entry === undefined) {
      starts = true;
      entry = this.#entry(key);
    } else if (entry.waiters.size >= this.#maxWaiters) {
      return Promise.reject(
        new NoviError(
          "rate-limited",
          "Too many people are waiting for this same query. Try again in a moment.",
          { details: { retryAfterSeconds: 5 } },
        ),
      );
    }
    const current = entry;
    return new Promise<Joined>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let deadline = waiter.deadline;
      const limit = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => leave(stoppedError("timeout")),
          Math.max(0, deadline - Date.now()),
        );
        timer.unref?.();
      };
      const registered: Registered = {
        onState: waiter.onState,
        resolve,
        reject,
        joined: !starts,
        start,
        joinedAt: Date.now(),
        postpone: (ms) => {
          deadline += ms;
          limit();
        },
        onMoved: waiter.onMoved,
        cleanup: () => {
          clearTimeout(timer);
          waiter.signal.removeEventListener("abort", onAbort);
        },
      };
      const leave = (error: NoviError) => {
        if (!current.waiters.delete(registered)) return;
        registered.cleanup();
        reject(error);
        if (current.waiters.size > 0) return;
        if (current.idle) {
          const rejoin = new AbortController();
          current.rejoin = rejoin;
          current.idle({ cancel: () => current.controller.abort(), rejoined: rejoin.signal });
        } else current.controller.abort();
      };
      const onAbort = () => leave(stoppedError("cancelled"));
      waiter.signal.addEventListener("abort", onAbort, { once: true });
      limit();
      current.waiters.add(registered);
      current.rejoin?.abort();
      current.rejoin = undefined;
      waiter.onState?.(current.state);
      if (starts) this.#run(key, current, registered);
    });
  }

  #entry(key: string): Entry {
    const entry: Entry = {
      controller: new AbortController(),
      state: "running",
      waiters: new Set(),
      starter: null,
    };
    this.#entries.set(key, entry);
    return entry;
  }

  /** Runs the execution as `starter`; a refusal of its own passes it to the next run waiting. */
  #run(key: string, entry: Entry, starter: Registered): void {
    entry.starter = starter;
    starter.joined = false;
    entry.idle = undefined;
    const control: ExecutionControl = {
      signal: entry.controller.signal,
      setState: (state) => {
        entry.state = state;
        for (const waiter of entry.waiters) waiter.onState?.(state);
      },
      whenIdle: (handler) => {
        entry.idle = handler;
      },
      waitedForPlace: (from, to) => {
        for (const waiter of entry.waiters) {
          const ms = to - Math.max(from, waiter.joinedAt);
          if (ms <= 0) continue;
          waiter.postpone(ms);
          if (waiter !== entry.starter) waiter.onMoved?.(ms);
        }
      },
    };
    const forget = () => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    };
    // Started after the entry is registered, so a run arriving meanwhile joins it.
    queueMicrotask(() => {
      starter.start(control).then(
        (executed) => {
          forget();
          // Each waiter still here takes a share of the result's memory.
          const waiters = [...entry.waiters];
          entry.waiters.clear();
          let shares = waiters.length;
          const giveBack = () => {
            shares--;
            if (shares <= 0) executed.hold?.release();
          };
          if (shares === 0) executed.hold?.release();
          for (const waiter of waiters) {
            waiter.cleanup();
            let given = false;
            waiter.resolve({
              result: executed.result,
              joined: waiter.joined,
              fromCache: executed.fromCache === true,
              release: () => {
                if (given) return;
                given = true;
                giveBack();
              },
            });
          }
        },
        (error: unknown) => {
          if (error instanceof OwnRefusal && !entry.controller.signal.aborted) {
            // Its run alone is refused; the next run waiting starts it as itself.
            if (entry.waiters.delete(starter)) {
              starter.cleanup();
              starter.reject(error.refusal);
            }
            const next = entry.waiters.values().next();
            if (!next.done) {
              this.#run(key, entry, next.value);
              return;
            }
            forget();
            return;
          }
          forget();
          const waiters = [...entry.waiters];
          entry.waiters.clear();
          const reason = error instanceof OwnRefusal ? error.refusal : error;
          for (const waiter of waiters) {
            waiter.cleanup();
            waiter.reject(reason);
          }
        },
      );
    });
  }
}
