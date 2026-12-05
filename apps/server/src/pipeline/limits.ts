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
  /** About how many bytes (as JSON) a result may hold; more is cut and the result marked truncated. */
  maxResultBytes: number;
  /** How long one run may take at its data source, in milliseconds. */
  timeoutMs: number;
  /** Runs one person may have at data sources at once. */
  perUser: number;
  /** Runs one data source may have at once, everyone's together. */
  perSource: number;
  /** How long a run waits for a free place before it is refused with `rate-limited`, in milliseconds. */
  queueWaitMs: number;
  /** How many runs may wait for one person or one data source; more are refused at once. */
  queueLength: number;
  /** Milliseconds between heartbeats on a run's stream. */
  heartbeatMs: number;
  /** Bytes the result cache may hold; 0 turns caching off for every data source. */
  cacheBytes: number;
}

export const DEFAULT_RUN_LIMITS: RunLimits = {
  defaultRows: 2_000,
  maxRows: 10_000,
  maxResultBytes: 64 * 1024 * 1024,
  timeoutMs: 5 * 60_000,
  perUser: 4,
  perSource: 16,
  queueWaitMs: 15_000,
  queueLength: 50,
  heartbeatMs: 10_000,
  cacheBytes: 128 * 1024 * 1024,
};

interface Waiter {
  user: string | null;
  source: string;
  admit(): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
  reject(error: unknown): void;
}

/**
 * Places for runs at data sources: at most `perUser` for one person and
 * `perSource` for one data source at a time. A run that finds no place
 * waits, in order of arrival, up to `queueWaitMs`; then it is refused with
 * `rate-limited` and a message saying which limit it met. Runs of the
 * system (profiling) count against the data source only.
 *
 * The places are this server's: replicas each keep their own.
 */
export class RunGate {
  readonly #limits: Pick<RunLimits, "perUser" | "perSource" | "queueWaitMs" | "queueLength">;
  readonly #running = new Map<string, number>();
  #waiting: Waiter[] = [];

  constructor(limits: Pick<RunLimits, "perUser" | "perSource" | "queueWaitMs" | "queueLength">) {
    this.#limits = limits;
  }

  /** How many runs hold a place for this person (`user:<id>`) or source (`source:<id>`). */
  running(key: string): number {
    return this.#running.get(key) ?? 0;
  }

  /**
   * Waits for a place for a run of `userId` (null for the system) on a data
   * source, and returns the function that gives it back. Aborting `signal`
   * while waiting gives up with `query-cancelled`.
   */
  async enter(
    userId: string | null,
    datasourceId: string,
    signal: AbortSignal,
  ): Promise<() => void> {
    if (signal.aborted) throw cancelled();
    const user = userId === null ? null : `user:${userId}`;
    const source = `source:${datasourceId}`;
    const queued = this.#waiting.some(
      (w) => w.source === source || (user !== null && w.user === user),
    );
    if (!queued && this.#fits(user, source)) return this.#admit(user, source);

    const waitingForUser = user === null ? 0 : this.#waiting.filter((w) => w.user === user).length;
    const waitingForSource = this.#waiting.filter((w) => w.source === source).length;
    if (
      waitingForUser >= this.#limits.queueLength ||
      waitingForSource >= this.#limits.queueLength
    ) {
      throw this.#refusal(user);
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        user,
        source,
        signal,
        admit: () => resolve(this.#admit(user, source)),
        reject,
        timer: setTimeout(() => this.#leave(waiter, this.#refusal(user)), this.#limits.queueWaitMs),
        onAbort: () => this.#leave(waiter, cancelled()),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  #fits(user: string | null, source: string): boolean {
    if (user !== null && this.running(user) >= this.#limits.perUser) return false;
    return this.running(source) < this.#limits.perSource;
  }

  #admit(user: string | null, source: string): () => void {
    for (const key of user === null ? [source] : [user, source]) {
      this.#running.set(key, this.running(key) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of user === null ? [source] : [user, source]) {
        const count = this.running(key) - 1;
        if (count > 0) this.#running.set(key, count);
        else this.#running.delete(key);
      }
      this.#admitWaiting();
    };
  }

  /** Admits waiting runs, oldest first, while places allow; one never overtakes an older one with a key in common. */
  #admitWaiting(): void {
    const blocked = new Set<string>();
    const still: Waiter[] = [];
    for (const waiter of this.#waiting) {
      const keys = waiter.user === null ? [waiter.source] : [waiter.user, waiter.source];
      if (!keys.some((key) => blocked.has(key)) && this.#fits(waiter.user, waiter.source)) {
        this.#settle(waiter);
        waiter.admit();
      } else {
        still.push(waiter);
        for (const key of keys) blocked.add(key);
      }
    }
    this.#waiting = still;
  }

  #settle(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }

  #leave(waiter: Waiter, error: NoviError): void {
    const index = this.#waiting.indexOf(waiter);
    if (index < 0) return;
    this.#waiting.splice(index, 1);
    this.#settle(waiter);
    waiter.reject(error);
    // Runs behind it may fit now that it no longer holds its turn.
    this.#admitWaiting();
  }

  /** The refusal for a run that found no place: the person's own limit if they are at it, else the source's. */
  #refusal(user: string | null): NoviError {
    const details = { retryAfterSeconds: Math.max(1, Math.ceil(this.#limits.queueWaitMs / 1000)) };
    if (user !== null && this.running(user) >= this.#limits.perUser) {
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

const cancelled = (): NoviError => new NoviError("query-cancelled", "The query was cancelled.");
