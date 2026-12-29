import { stoppedError } from "@novi/connectors";
import { NoviError, type RunState } from "@novi/core";
import type { CachedResult } from "./cache.ts";
import type { MemoryHold, MemoryPerson } from "./memory.ts";
import { RunProgress } from "./progress.ts";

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
 *   time is up. **Its time does not run while the execution waits for a
 *   turn** (a place at the data source or at the person's limit, room for
 *   its result, a place to combine, a turn of an input): the execution
 *   stops every waiter's time for the wait (`ExecutionControl.pause`), a
 *   run that joins meanwhile starts stopped, and when the wait ends each
 *   time limit is armed again with what it had left. Leaving (the client
 *   closing its request, as a page's Stop does) or the server stopping
 *   ends a wait at once, as the wait's own limit does. The execution is cancelled when its
 *   last waiter leaves, unless it said what to do instead (`whenIdle`:
 *   runs on other servers may be waiting on it). A run arriving once it
 *   was cancelled starts another. It runs within the time of the run that
 *   started it.
 * - A finished execution leaves the registry at once: later runs read the
 *   cache, if the source has one, or execute again.
 * - **Whose execution it is.** It runs as the run that started it (its
 *   person, its time). A refusal about that run rather than the statement
 *   (`OwnRefusal`: its person's limit, its server's memory, its server not
 *   current, its own wait for a turn) ends that run alone, and the
 *   execution passes to the next run waiting on it, which starts it as
 *   itself. A refusal for its person's share of memory ends every run of
 *   that person waiting on it: theirs is the same share. Only what the
 *   statement did (it failed, its source refused it) reaches every waiter.
 * - **What a run learned is its execution's** (`ExecutionControl.learned`):
 *   a run that could not have its room runs again with its whole limit
 *   reserved, and a run that takes the execution over starts there, so
 *   an execution runs its statement at its source at most twice for want
 *   of room, whoever runs it.
 */

/**
 * A refusal of one run for a reason of its own, not of its statement: the
 * run gets `refusal`, and the runs sharing its execution go on without it.
 */
export class OwnRefusal extends Error {
  readonly refusal: NoviError;
  /**
   * Set where the refusal was for this person's share of memory: every run
   * of theirs waiting on the execution is refused with it.
   */
  readonly share: { person: MemoryPerson } | undefined;

  constructor(refusal: NoviError, share?: { person: MemoryPerson }) {
    super(refusal.message);
    this.name = "OwnRefusal";
    this.refusal = refusal;
    this.share = share;
  }
}

/** What runs of an execution learned, for whoever runs it next. */
export interface Learned {
  /** That its run could not have its room as it grew: it reserves its whole limit. */
  reserved: boolean;
}

/** What an execution hands its waiters: the result, and the memory it holds. */
export interface Executed {
  result: CachedResult;
  /** Released once every waiter has given back its share; absent when nothing is held (a cache hit). */
  hold?: MemoryHold | undefined;
  /**
   * Whether the result was read from where results are kept rather than
   * computed for it; for a combined one, whether any of its inputs was.
   */
  fromCache?: boolean | undefined;
  /**
   * Whether its run found it kept as it was about to execute the statement:
   * it may be from before a run that joined was sent.
   */
  keptBefore?: boolean | undefined;
}

/** What a waiter gets: the result, whether it joined another's execution, and its share to give back. */
export interface Joined {
  result: CachedResult;
  joined: boolean;
  /** As the execution said it (`Executed.fromCache`). */
  fromCache: boolean;
  /** As the execution said it (`Executed.keptBefore`). */
  keptBefore: boolean;
  /** Gives back this waiter's share of the result's memory, once it has been written. */
  release(): void;
}

/** What starting an execution gives it. */
export interface ExecutionControl {
  /** Aborted when its last waiter has left (or when `whenIdle`'s handler cancels it). */
  signal: AbortSignal;
  /** Tells the waiters what it is doing, for their heartbeats. */
  progress: RunProgress;
  /**
   * Replaces cancelling at once when the last waiter leaves: `handler` is
   * called then instead, and cancels when it decides to. `rejoined` aborts
   * if a run joins again before it has.
   */
  whenIdle(handler: (idle: { cancel(): void; rejoined: AbortSignal }) => void): void;
  /**
   * Stops every waiter's time while the execution waits for a turn: no
   * waiter's time limit runs until the returned function is called, and a
   * run that joins meanwhile starts stopped. Then each time limit is armed
   * again with what it had left, and each waiter, the run it runs as
   * among them, is told its deadline moved by the part of the wait it was
   * here for (`Waiter.onMoved`). Stops nest: time runs again when the last
   * has ended. The returned function does its part once.
   */
  pause(): () => void;
  /** When the stop under way began, as `Date.now()` milliseconds; null while time runs. */
  stoppedSince(): number | null;
  /**
   * Tells `watcher` each time every waiter's time stops, and each time it
   * runs again (once each waiter has been told its deadline moved), for
   * whoever says so to waiters elsewhere; at once, when it is stopped now.
   * One watcher: the run the execution runs as.
   */
  watchClock(watcher: ClockWatcher): void;
  /** What its runs learned, kept for whoever runs it after. */
  learned: Learned;
}

/** Told when an execution's waiters' time stops and runs again (`ExecutionControl.watchClock`). */
export interface ClockWatcher {
  stopped(): void;
  /** Its clock is running. Its driver may still be waiting for a connection or more room. */
  timed(state: RunState): void;
}

/**
 * A run's time, stopped while it waits for a turn. Stops nest: `stopped`
 * is told when the first begins, and `restarted` when the last ends, with
 * the interval it was stopped (`Date.now()` milliseconds).
 */
export class TurnClock {
  #stops = 0;
  #since = 0;
  readonly #stopped: () => void;
  readonly #restarted: (from: number, to: number) => void;

  constructor(stopped: () => void, restarted: (from: number, to: number) => void) {
    this.#stopped = stopped;
    this.#restarted = restarted;
  }

  /** Stops it until the returned function is called; calling that again does nothing. */
  pause(): () => void {
    if (this.#stops++ === 0) {
      this.#since = Date.now();
      this.#stopped();
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.#stops === 0) this.#restarted(this.#since, Date.now());
    };
  }

  /** When the stop under way began, as `Date.now()` milliseconds; null while it runs. */
  get since(): number | null {
    return this.#stops > 0 ? this.#since : null;
  }
}

/** A run waiting on an execution. */
export interface Waiter {
  /** Its client going away: it leaves with `query-cancelled`. */
  signal: AbortSignal;
  /** When its own time is up, as `Date.now()` milliseconds: it leaves with `query-timeout`. */
  deadline: number;
  /** Where its own time ran out, if the starter was still waiting for its engine. */
  timeout?: () => NoviError;
  /** Told what the execution is doing, at once and on each change. */
  onState?: ((state: RunState) => void) | undefined;
  /** Told that its deadline moved later by `ms`: the execution waited for a turn (`ExecutionControl.pause`). */
  onMoved?: ((ms: number) => void) | undefined;
  /** Whose run it is, as memory counts people (`MemoryPerson`); none for one that is no one's. */
  person?: MemoryPerson | undefined;
  /**
   * Told that the execution stopped its time to wait for a turn; what it
   * returns is called once when its time runs again, or when it leaves
   * first. An input passes the stop on to its question's run.
   */
  onPause?: (() => () => void) | undefined;
}

interface Entry {
  controller: AbortController;
  progress: RunProgress;
  /** Every run waiting on it, the one whose start is running among them while it is here. */
  waiters: Set<Registered>;
  /** Its waiters' time, stopped while it waits for a turn. */
  clock: TurnClock;
  /** Told of the clock's stops by the run it runs as. */
  watch?: ClockWatcher | undefined;
  /** The run it runs as. */
  starter: Registered | null;
  idle?: ((idle: { cancel(): void; rejoined: AbortSignal }) => void) | undefined;
  /** Aborted when a run joins while the idle handler decides. */
  rejoin?: AbortController | undefined;
  learned: Learned;
}

interface Registered {
  onState?: ((state: RunState) => void) | undefined;
  person: MemoryPerson | undefined;
  resolve(joined: Joined): void;
  reject(error: unknown): void;
  /** Whether it shares another run's execution; false for the run the execution runs as. */
  joined: boolean;
  /** How this run would start the execution as itself. */
  start: (control: ExecutionControl) => Promise<Executed>;
  /** When it joined, as `Date.now()` milliseconds. */
  joinedAt: number;
  /** Stops its time limit (the execution waits for a turn). */
  stop(): void;
  /** Arms its time limit again, its deadline moved later by `ms`. */
  restart(ms: number): void;
  cleanup(): void;
}

export class Executions {
  readonly #maxWaiters: number;
  readonly #entries = new Map<string, Entry>();

  constructor(maxWaiters: number) {
    this.#maxWaiters = maxWaiters;
  }

  /**
   * Whether a run of `key` would join an execution under way (`join`): one
   * every run here has left counts too, while it goes on for other servers'.
   */
  has(key: string): boolean {
    return this.#entries.get(key)?.controller.signal.aborted === false;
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
      // What its own `onPause` returned, while its time is stopped.
      let resumeOuter: (() => void) | undefined;
      const limit = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => leave(waiter.timeout?.() ?? stoppedError("timeout")),
          Math.max(0, deadline - Date.now()),
        );
        timer.unref();
      };
      const passOn = () => {
        const resume = resumeOuter;
        resumeOuter = undefined;
        resume?.();
      };
      const registered: Registered = {
        onState: waiter.onState,
        person: waiter.person,
        resolve,
        reject,
        joined: !starts,
        start,
        joinedAt: Date.now(),
        stop: () => {
          clearTimeout(timer);
          timer = undefined;
          resumeOuter = waiter.onPause?.();
        },
        restart: (ms) => {
          if (ms > 0) {
            deadline += ms;
            waiter.onMoved?.(ms);
          }
          passOn();
          limit();
        },
        cleanup: () => {
          clearTimeout(timer);
          waiter.signal.removeEventListener("abort", onAbort);
          passOn();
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
      // One that joins while the execution waits for a turn starts stopped.
      if (current.clock.since === null) limit();
      else registered.stop();
      current.waiters.add(registered);
      current.rejoin?.abort();
      current.rejoin = undefined;
      waiter.onState?.(current.progress.state);
      if (starts) this.#run(key, current, registered);
    });
  }

  #entry(key: string): Entry {
    const waiters = new Set<Registered>();
    const entry: Entry = {
      controller: new AbortController(),
      progress: new RunProgress((state) => {
        if (entry.clock.since === null) entry.watch?.timed(state);
        for (const waiter of entry.waiters) waiter.onState?.(state);
      }),
      waiters,
      clock: new TurnClock(
        () => {
          for (const waiter of waiters) waiter.stop();
          entry.watch?.stopped();
        },
        (from, to) => {
          for (const waiter of [...waiters]) waiter.restart(to - Math.max(from, waiter.joinedAt));
          entry.watch?.timed(entry.progress.state);
        },
      ),
      starter: null,
      learned: { reserved: false },
    };
    this.#entries.set(key, entry);
    return entry;
  }

  /** Runs the execution as `starter`; a refusal of its own passes it to the next run waiting. */
  #run(key: string, entry: Entry, starter: Registered): void {
    entry.starter = starter;
    starter.joined = false;
    entry.idle = undefined;
    entry.watch = undefined;
    const control: ExecutionControl = {
      signal: entry.controller.signal,
      progress: entry.progress,
      whenIdle: (handler) => {
        entry.idle = handler;
      },
      pause: () => entry.clock.pause(),
      stoppedSince: () => entry.clock.since,
      watchClock: (watcher) => {
        entry.watch = watcher;
        if (entry.clock.since !== null) watcher.stopped();
      },
      learned: entry.learned,
    };
    control.progress.onWait();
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
              keptBefore: executed.keptBefore === true,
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
            // Its run alone is refused (with its person's, for their share); the next run
            // waiting starts it as itself.
            const share = error.share;
            const refused = [starter];
            if (share !== undefined) {
              for (const waiter of entry.waiters) {
                if (waiter !== starter && waiter.person === share.person) refused.push(waiter);
              }
            }
            for (const waiter of refused) {
              if (entry.waiters.delete(waiter)) {
                waiter.cleanup();
                waiter.reject(error.refusal);
              }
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
