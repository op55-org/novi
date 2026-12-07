import { NoviError } from "@novi/core";

/**
 * Bytes of results the whole server holds at once. A run that will execute
 * reserves its worst case (its result limit) before it reads a row, waiting
 * in order of arrival while the reservations held do not leave room, and
 * gives back what its result does not use as soon as the result is read.
 * What it keeps is held until the last run that shares the result has
 * written it to its client.
 *
 * Bytes are those of results as sent (`valueBytes` in `@novi/connectors`).
 * The bound is this server's: replicas each keep their own.
 */

/** A reservation: resized once the result's size is known, released once it is written. */
export interface MemoryHold {
  /** The bytes it holds now. */
  readonly bytes: number;
  /** Keeps `bytes` instead of what it held, at most what it reserved. */
  shrink(bytes: number): void;
  /** Gives everything back; once only. */
  release(): void;
}

interface Waiter {
  bytes: number;
  resolve(hold: MemoryHold): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

export class ResultMemory {
  readonly #limit: number;
  readonly #waitMs: number;
  #held = 0;
  #waiting: Waiter[] = [];

  /** `limit`: bytes held at once; `waitMs`: how long a reservation may wait for room. */
  constructor(limit: number, waitMs: number) {
    this.#limit = limit;
    this.#waitMs = waitMs;
  }

  /** The bytes reserved now. */
  get held(): number {
    return this.#held;
  }

  /**
   * Reserves `bytes` (at most the whole limit), waiting while there is no
   * room. Aborting `signal` while waiting gives up with `query-cancelled`;
   * waiting too long, with `rate-limited`. `waitUntil` (as
   * `performance.now()`) ends the wait sooner, for a run that already
   * waited for its turn.
   */
  async reserve(bytes: number, signal: AbortSignal, waitUntil?: number): Promise<MemoryHold> {
    if (signal.aborted) throw new NoviError("query-cancelled", "The query was cancelled.");
    const wanted = Math.max(0, Math.min(bytes, this.#limit));
    if (this.#waiting.length === 0 && this.#held + wanted <= this.#limit) return this.#hold(wanted);
    const waitMs = Math.min(
      this.#waitMs,
      (waitUntil ?? Number.POSITIVE_INFINITY) - performance.now(),
    );
    if (waitMs <= 0) throw busy(this.#waitMs);
    return new Promise<MemoryHold>((resolve, reject) => {
      const waiter: Waiter = {
        bytes: wanted,
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.#leave(waiter, busy(this.#waitMs)), waitMs),
        onAbort: () =>
          this.#leave(waiter, new NoviError("query-cancelled", "The query was cancelled.")),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  #hold(bytes: number): MemoryHold {
    this.#held += bytes;
    let current = bytes;
    let released = false;
    return {
      get bytes() {
        return current;
      },
      shrink: (next) => {
        if (released) return;
        const kept = Math.max(0, Math.min(current, next));
        this.#held -= current - kept;
        current = kept;
        this.#admit();
      },
      release: () => {
        if (released) return;
        released = true;
        this.#held -= current;
        current = 0;
        this.#admit();
      },
    };
  }

  /** Admits waiting reservations, oldest first, while they fit. */
  #admit(): void {
    while (this.#waiting.length > 0) {
      const next = this.#waiting[0] as Waiter;
      if (this.#held + next.bytes > this.#limit) return;
      this.#waiting.shift();
      this.#settle(next);
      next.resolve(this.#hold(next.bytes));
    }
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
    this.#admit();
  }
}

const busy = (waitMs: number) =>
  new NoviError(
    "rate-limited",
    "The server is busy holding other large results. Try again in a moment, or narrow the question so its result is smaller.",
    { details: { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) } },
  );
