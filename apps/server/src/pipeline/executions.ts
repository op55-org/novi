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
 */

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
}

/** A run waiting on an execution. */
export interface Waiter {
  /** Its client going away: it leaves with `query-cancelled`. */
  signal: AbortSignal;
  /** When its own time is up, as `Date.now()` milliseconds: it leaves with `query-timeout`. */
  deadline: number;
  /** Told what the execution is doing, at once and on each change. */
  onState?: ((state: RunState) => void) | undefined;
}

interface Entry {
  controller: AbortController;
  state: RunState;
  waiters: Set<Registered>;
  idle?: ((idle: { cancel(): void; rejoined: AbortSignal }) => void) | undefined;
  /** Aborted when a run joins while the idle handler decides. */
  rejoin?: AbortController | undefined;
}

interface Registered {
  onState?: ((state: RunState) => void) | undefined;
  resolve(joined: Joined): void;
  reject(error: unknown): void;
  joined: boolean;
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
    let joined = true;
    if (entry === undefined) {
      joined = false;
      entry = this.#start(key, start);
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
      const registered: Registered = {
        onState: waiter.onState,
        resolve,
        reject,
        joined,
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
      timer = setTimeout(
        () => leave(stoppedError("timeout")),
        Math.max(0, waiter.deadline - Date.now()),
      );
      timer.unref?.();
      current.waiters.add(registered);
      current.rejoin?.abort();
      current.rejoin = undefined;
      waiter.onState?.(current.state);
    });
  }

  #start(key: string, start: (control: ExecutionControl) => Promise<Executed>): Entry {
    const entry: Entry = {
      controller: new AbortController(),
      state: "running",
      waiters: new Set(),
    };
    this.#entries.set(key, entry);
    const control: ExecutionControl = {
      signal: entry.controller.signal,
      setState: (state) => {
        entry.state = state;
        for (const waiter of entry.waiters) waiter.onState?.(state);
      },
      whenIdle: (handler) => {
        entry.idle = handler;
      },
    };
    const forget = () => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    };
    // Started after the entry is registered, so a run arriving meanwhile joins it.
    queueMicrotask(() => {
      start(control).then(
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
          forget();
          const waiters = [...entry.waiters];
          entry.waiters.clear();
          for (const waiter of waiters) {
            waiter.cleanup();
            waiter.reject(error);
          }
        },
      );
    });
    return entry;
  }
}
