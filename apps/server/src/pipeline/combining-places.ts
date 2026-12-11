import { NoviError } from "@novi/core";

interface Waiter {
  resolve(release: () => void): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

/**
 * The combining steps this server runs at once (`RunLimits.combineAtOnce`),
 * each in a database of its own with at most `combineMemoryBytes`: so the
 * memory combining takes is bounded beside the results the server holds.
 * A run asks for a place only once every input of its question has ended
 * and given back its place at its source and at its person's limit, so it
 * holds no place while it waits for this one. It waits in order of arrival,
 * within its wait for a turn, and is refused with `rate-limited` past it.
 */
export class CombiningPlaces {
  readonly #limit: number;
  #taken = 0;
  readonly #waiting: Waiter[] = [];

  constructor(limit: number) {
    this.#limit = Math.max(1, limit);
  }

  /** The places taken now. */
  get taken(): number {
    return this.#taken;
  }

  /** The runs waiting for a place now. */
  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * A place, given back by calling what it resolves to, once. `waitUntil`
   * (as `performance.now()`) is when the run's wait for its turn ends.
   */
  async enter(signal: AbortSignal, waitUntil: number): Promise<() => void> {
    if (signal.aborted) throw new NoviError("query-cancelled", "The query was cancelled.");
    if (this.#waiting.length === 0 && this.#taken < this.#limit) return this.#take();
    const waitMs = waitUntil - performance.now();
    if (waitMs <= 0) throw busy();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.#leave(waiter, busy()), waitMs),
        onAbort: () =>
          this.#leave(waiter, new NoviError("query-cancelled", "The query was cancelled.")),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  #take(): () => void {
    this.#taken++;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.#taken--;
      this.#admit();
    };
  }

  #admit(): void {
    while (this.#waiting.length > 0 && this.#taken < this.#limit) {
      const next = this.#waiting.shift();
      if (next === undefined) return;
      clearTimeout(next.timer);
      next.signal.removeEventListener("abort", next.onAbort);
      next.resolve(this.#take());
    }
  }

  #leave(waiter: Waiter, error: NoviError): void {
    const index = this.#waiting.indexOf(waiter);
    if (index < 0) return;
    this.#waiting.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(error);
  }
}

const busy = () =>
  new NoviError(
    "rate-limited",
    "The server is busy combining data sources for other questions. Try again in a moment.",
    { details: { retryAfterSeconds: 2 } },
  );
