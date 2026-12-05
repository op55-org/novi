import { NoviError } from "@novi/core";

/** The limits every run is held to. */
export interface RunLimits {
  /** Rows a run returns when its last step does not summarize and sets no limit of its own. */
  defaultRows: number;
  /**
   * The most rows any run returns: the most a step that does not summarize
   * may ask for, the most groups a summarized one returns, and the most rows
   * of a native query.
   */
  maxRows: number;
  /**
   * Bytes a result may hold, as sent: each value's JSON text in UTF-8,
   * counted in full (`valueBytes` in `@novi/connectors`). More is cut and the
   * result marked truncated; drivers never hand over a value past it. The
   * server holds at most about twice this in memory for one result.
   */
  maxResultBytes: number;
  /** How long one run may take at its data source, in milliseconds. */
  timeoutMs: number;
  /** Runs one person may have at data sources at once. */
  perUser: number;
  /** Runs one data source may have at once, everyone's together. */
  perSource: number;
  /** Runs of the system (profiling) one data source may have at once, apart from people's. */
  backgroundPerSource: number;
  /** How long a run waits for a free place before it is refused with `rate-limited`, in milliseconds. */
  queueWaitMs: number;
  /** How many runs may wait for one data source's place; more are refused at once. */
  queueLength: number;
  /** How many of one person's runs may wait for their own place; more are refused at once. */
  userQueueLength: number;
  /** Milliseconds between heartbeats on a run's stream. */
  heartbeatMs: number;
  /** Bytes the result cache may hold; 0 turns caching off for every data source. */
  cacheBytes: number;
  /**
   * Bytes of results the whole server holds at once, across sources and
   * requests (measured as `maxResultBytes` is). A run is admitted to execute
   * only when its worst case fits; four results at the limit by default.
   */
  heldResultBytes: number;
  /** How long a stream's client may go without reading before its runs are cancelled, in milliseconds. */
  stallMs: number;
  /** How many runs may wait on one execution of a statement they share. */
  maxWaiters: number;
  /** How long listing a filter's values may take, in milliseconds; past it the list is incomplete. */
  valuesTimeoutMs: number;
  /** The most values one list gives. */
  valuesMaxRows: number;
  /** The most rows a download writes. */
  downloadMaxRows: number;
  /** How long a download may take, from when it starts, in milliseconds. */
  downloadTimeoutMs: number;
  /** About how many bytes a download may read (as `valueBytes` counts them). */
  downloadMaxBytes: number;
}

export const DEFAULT_RUN_LIMITS: RunLimits = {
  defaultRows: 2_000,
  maxRows: 10_000,
  maxResultBytes: 64 * 1024 * 1024,
  timeoutMs: 5 * 60_000,
  perUser: 4,
  perSource: 16,
  backgroundPerSource: 1,
  queueWaitMs: 15_000,
  queueLength: 50,
  userQueueLength: 20,
  heartbeatMs: 10_000,
  cacheBytes: 128 * 1024 * 1024,
  heldResultBytes: 4 * 64 * 1024 * 1024,
  stallMs: 30_000,
  maxWaiters: 1_000,
  valuesTimeoutMs: 10_000,
  valuesMaxRows: 1_000,
  downloadMaxRows: 1_000_000,
  downloadTimeoutMs: 30 * 60_000,
  downloadMaxBytes: 2 ** 30,
};

/**
 * The limits with `overrides` applied. Unless it is given, the bytes held at
 * once follow the result limit: four results at it.
 */
export function resolveRunLimits(overrides: Partial<RunLimits>): RunLimits {
  const limits: RunLimits = { ...DEFAULT_RUN_LIMITS, ...overrides };
  if (overrides.heldResultBytes === undefined) limits.heldResultBytes = 4 * limits.maxResultBytes;
  return limits;
}

/** What a run asks of the gate besides its keys. */
export interface EnterOptions {
  /** Aborted while waiting: give up with `query-cancelled`. */
  signal: AbortSignal;
  /** Called once if the run has to wait for a place, before it waits. */
  onWait?: (() => void) | undefined;
}

interface Waiter {
  user: string | null;
  source: string;
  /** Whether it holds its person's place (it then waits, if at all, for the source's). */
  holdsUser: boolean;
  resolve(release: () => void): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

/**
 * Places for runs at data sources: at most `perUser` for one person and
 * `perSource` for one data source at a time. A run first takes its
 * person's place, then the source's, and waits only on the one that is
 * full, in order of arrival:
 *
 * | Waiting for | Queue | Bounded by |
 * | --- | --- | --- |
 * | Its person's place | That person's | `userQueueLength` |
 * | The source's place | That source's | `queueLength` |
 *
 * A run in a source's queue already holds its person's place, so one person
 * has at most `perUser` runs there: someone who fills their own queue costs
 * nobody else a place. A run waits `queueWaitMs` in all, then is refused
 * with `rate-limited` and a message saying which limit it met. Runs of the
 * system (profiling) are a class of their own: `backgroundPerSource` places
 * per source (`background:<id>`), apart from people's, so they never take a
 * place a question needs.
 *
 * The places are this server's: replicas each keep their own.
 */
export class RunGate {
  readonly #limits: GateLimits;
  readonly #running = new Map<string, number>();
  readonly #userQueues = new Map<string, Waiter[]>();
  readonly #sourceQueues = new Map<string, Waiter[]>();

  constructor(limits: GateLimits) {
    this.#limits = limits;
  }

  /** How many runs hold a place for this person (`user:<id>`) or source (`source:<id>`). */
  running(key: string): number {
    return this.#running.get(key) ?? 0;
  }

  /** How many runs wait for this person's place (`user:<id>`) or this source's (`source:<id>`). */
  waiting(key: string): number {
    return (this.#userQueues.get(key) ?? this.#sourceQueues.get(key) ?? []).length;
  }

  /**
   * Waits for a place for a run of `userId` (null for the system) on a data
   * source, and returns the function that gives it back. Aborting the signal
   * while waiting gives up with `query-cancelled`.
   */
  async enter(
    userId: string | null,
    datasourceId: string,
    options: EnterOptions,
  ): Promise<() => void> {
    const { signal } = options;
    if (signal.aborted) throw cancelled();
    const user = userId === null ? null : `user:${userId}`;
    const source = `${userId === null ? "background" : "source"}:${datasourceId}`;
    let holdsUser = false;
    if (user !== null) {
      if (this.#userFree(user)) {
        this.#take(user);
        holdsUser = true;
      } else if (queueOf(this.#userQueues, user).length >= this.#limits.userQueueLength) {
        throw this.#refusal("user");
      }
    }
    if (holdsUser || user === null) {
      if (this.#sourceFree(source)) {
        this.#take(source);
        return this.#releaser(user, source);
      }
      if (queueOf(this.#sourceQueues, source).length >= this.#limits.queueLength) {
        if (holdsUser && user !== null) this.#give(user);
        throw this.#refusal("source");
      }
    }
    options.onWait?.();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        user,
        source,
        holdsUser,
        signal,
        resolve,
        reject,
        // Refused for the limit it waits on when the time is up.
        timer: setTimeout(
          () =>
            this.#leave(
              waiter,
              this.#refusal(waiter.holdsUser || user === null ? "source" : "user"),
            ),
          this.#limits.queueWaitMs,
        ),
        onAbort: () => this.#leave(waiter, cancelled()),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      if (holdsUser || user === null) queueOf(this.#sourceQueues, source).push(waiter);
      else queueOf(this.#userQueues, user as string).push(waiter);
    });
  }

  /** Whether a person's place is free to a newcomer: under the limit, and nobody of theirs waiting. */
  #userFree(user: string): boolean {
    return (
      this.running(user) < this.#limits.perUser && queueOf(this.#userQueues, user).length === 0
    );
  }

  #sourceFree(source: string): boolean {
    return (
      this.running(source) < this.#placesOf(source) &&
      queueOf(this.#sourceQueues, source).length === 0
    );
  }

  /** How many runs a source key holds at once: people's, or the system's. */
  #placesOf(source: string): number {
    return source.startsWith("background:")
      ? this.#limits.backgroundPerSource
      : this.#limits.perSource;
  }

  #take(key: string): void {
    this.#running.set(key, this.running(key) + 1);
  }

  #give(key: string): void {
    const count = this.running(key) - 1;
    if (count > 0) this.#running.set(key, count);
    else this.#running.delete(key);
    if (key.startsWith("user:")) this.#pumpUser(key);
    else this.#pumpSource(key);
  }

  #releaser(user: string | null, source: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#give(source);
      if (user !== null) this.#give(user);
    };
  }

  /** Moves a person's waiting runs, oldest first, to their source while the person has places. */
  #pumpUser(user: string): void {
    const queue = queueOf(this.#userQueues, user);
    while (queue.length > 0 && this.running(user) < this.#limits.perUser) {
      const waiter = queue.shift() as Waiter;
      this.#take(user);
      waiter.holdsUser = true;
      if (this.#sourceFree(waiter.source)) {
        this.#take(waiter.source);
        this.#admit(waiter);
      } else if (queueOf(this.#sourceQueues, waiter.source).length >= this.#limits.queueLength) {
        this.#settle(waiter);
        this.#give(user);
        waiter.reject(this.#refusal("source"));
      } else {
        queueOf(this.#sourceQueues, waiter.source).push(waiter);
      }
    }
    if (queue.length === 0) this.#userQueues.delete(user);
  }

  /** Admits a source's waiting runs, oldest first, while it has places. */
  #pumpSource(source: string): void {
    const queue = queueOf(this.#sourceQueues, source);
    while (queue.length > 0 && this.running(source) < this.#placesOf(source)) {
      const waiter = queue.shift() as Waiter;
      this.#take(source);
      this.#admit(waiter);
    }
    if (queue.length === 0) this.#sourceQueues.delete(source);
  }

  #admit(waiter: Waiter): void {
    this.#settle(waiter);
    waiter.resolve(this.#releaser(waiter.user, waiter.source));
  }

  #settle(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }

  #leave(waiter: Waiter, error: NoviError): void {
    const queues = waiter.holdsUser || waiter.user === null ? this.#sourceQueues : this.#userQueues;
    const key = waiter.holdsUser || waiter.user === null ? waiter.source : (waiter.user as string);
    const queue = queueOf(queues, key);
    const index = queue.indexOf(waiter);
    if (index < 0) return;
    queue.splice(index, 1);
    if (queue.length === 0) queues.delete(key);
    this.#settle(waiter);
    waiter.reject(error);
    // The person's place it held, if any, goes to their next run.
    if (waiter.holdsUser && waiter.user !== null) this.#give(waiter.user);
  }

  /** The refusal for a run that found no place: its person's limit, or its source's. */
  #refusal(limit: "user" | "source"): NoviError {
    const details = { retryAfterSeconds: Math.max(1, Math.ceil(this.#limits.queueWaitMs / 1000)) };
    if (limit === "user") {
      return new NoviError(
        "rate-limited",
        `You already have ${this.#limits.perUser} queries running. Wait for one to finish, or close a dashboard or tab you no longer need, then try again.`,
        { details },
      );
    }
    return new NoviError(
      "rate-limited",
      "This data source is busy with other queries. Try again in a moment; if it keeps happening, ask an administrator to raise its limit.",
      { details },
    );
  }
}

type GateLimits = Pick<
  RunLimits,
  | "perUser"
  | "perSource"
  | "backgroundPerSource"
  | "queueWaitMs"
  | "queueLength"
  | "userQueueLength"
>;

function queueOf(queues: Map<string, Waiter[]>, key: string): Waiter[] {
  let queue = queues.get(key);
  if (!queue) {
    queue = [];
    queues.set(key, queue);
  }
  return queue;
}

const cancelled = (): NoviError => new NoviError("query-cancelled", "The query was cancelled.");
