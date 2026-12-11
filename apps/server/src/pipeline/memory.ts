import { NoviError } from "@novi/core";

/**
 * Bytes of results the whole server holds at once. A run that will execute
 * reserves its worst case (its result limit) before it reads a row, waiting
 * while the reservations held do not leave room, and gives back what its
 * result does not use as soon as the result is read. What it keeps is held
 * until the last run that shares the result has written it to its client;
 * a combined download's answer, until its file is read or its time is up.
 *
 * - **Each reservation is a person's**, as places and turns are: the
 *   person of the run that makes it (`personOf`), the system's own work
 *   counted as one more person. One person's holds together take at most
 *   half of the server's bytes; a person who holds nothing may always take
 *   one reservation, so a limit set below two results never shuts anyone
 *   out. Past their share a reservation waits, as one waiting for room
 *   does, and is then refused in words that say it is their own open
 *   results and downloads that are in the way.
 * - **Who goes first.** Reservations waiting for room are admitted oldest
 *   first while they fit, and a large one is not passed by later small
 *   ones. One waiting for its person's share holds nobody else up; within
 *   one person's, theirs go in the order they came.
 *
 * Bytes are those of results as sent (`valueBytes` in `@novi/connectors`),
 * or what a held answer costs held where that is more (`Kept.bytes`). The
 * bound is this server's: replicas each keep their own.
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

/** Whose a reservation is: a person's id, or null for the system's own work. */
export type MemoryPerson = string | null;

interface Waiter {
  person: MemoryPerson;
  bytes: number;
  resolve(hold: MemoryHold): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

export class ResultMemory {
  readonly #limit: number;
  readonly #share: number;
  readonly #waitMs: number;
  #held = 0;
  readonly #heldBy = new Map<MemoryPerson, number>();
  #waiting: Waiter[] = [];

  /** `limit`: bytes held at once; `waitMs`: how long a reservation may wait for room. */
  constructor(limit: number, waitMs: number) {
    this.#limit = limit;
    this.#share = Math.floor(limit / 2);
    this.#waitMs = waitMs;
  }

  /** The bytes reserved now. */
  get held(): number {
    return this.#held;
  }

  /** The bytes `person`'s reservations hold now. */
  heldBy(person: MemoryPerson): number {
    return this.#heldBy.get(person) ?? 0;
  }

  /** How many reservations wait. */
  get waiting(): number {
    return this.#waiting.length;
  }

  /**
   * Reserves `bytes` (at most the whole limit) as `person`'s, waiting while
   * there is no room or their share is taken. Aborting `signal` while
   * waiting gives up with `query-cancelled`; waiting too long, with
   * `rate-limited`, in words of their share where that is what stood in the
   * way. `waitUntil` (as `performance.now()`) ends the wait sooner, for a
   * run that already waited for its turn.
   */
  async reserve(
    person: MemoryPerson,
    bytes: number,
    signal: AbortSignal,
    waitUntil?: number,
  ): Promise<MemoryHold> {
    if (signal.aborted) throw new NoviError("query-cancelled", "The query was cancelled.");
    const wanted = Math.max(0, Math.min(bytes, this.#limit));
    if (this.#withinShare(person, wanted) && this.#roomNow(wanted)) {
      return this.#hold(person, wanted);
    }
    const waitMs = Math.min(
      this.#waitMs,
      (waitUntil ?? Number.POSITIVE_INFINITY) - performance.now(),
    );
    if (waitMs <= 0) throw this.#refusal(person, wanted);
    return new Promise<MemoryHold>((resolve, reject) => {
      const waiter: Waiter = {
        person,
        bytes: wanted,
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.#leave(waiter, this.#refusal(person, wanted)), waitMs),
        onAbort: () =>
          this.#leave(waiter, new NoviError("query-cancelled", "The query was cancelled.")),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiting.push(waiter);
    });
  }

  /** Whether `person` may hold `bytes` more: within half the limit, or their first. */
  #withinShare(person: MemoryPerson, bytes: number): boolean {
    const held = this.heldBy(person);
    return held === 0 || held + bytes <= this.#share;
  }

  /** Whether `bytes` fit now, with no earlier reservation waiting for room ahead of them. */
  #roomNow(bytes: number): boolean {
    if (this.#held + bytes > this.#limit) return false;
    const blocked = new Set<MemoryPerson>();
    for (const waiter of this.#waiting) {
      if (blocked.has(waiter.person) || !this.#withinShare(waiter.person, waiter.bytes)) {
        blocked.add(waiter.person);
        continue;
      }
      // An earlier reservation waits for room alone: it goes first.
      return false;
    }
    return true;
  }

  /** The refusal of `person`'s reservation of `bytes` that waited too long. */
  #refusal(person: MemoryPerson, bytes: number): NoviError {
    return this.#withinShare(person, bytes) ? busy(this.#waitMs) : ownShare(this.#waitMs);
  }

  #hold(person: MemoryPerson, bytes: number): MemoryHold {
    this.#held += bytes;
    this.#heldBy.set(person, this.heldBy(person) + bytes);
    let current = bytes;
    let released = false;
    const give = (amount: number) => {
      this.#held -= amount;
      const left = this.heldBy(person) - amount;
      if (left <= 0) this.#heldBy.delete(person);
      else this.#heldBy.set(person, left);
    };
    return {
      get bytes() {
        return current;
      },
      shrink: (next) => {
        if (released) return;
        const kept = Math.max(0, Math.min(current, next));
        give(current - kept);
        current = kept;
        this.#admit();
      },
      release: () => {
        if (released) return;
        released = true;
        give(current);
        current = 0;
        this.#admit();
      },
    };
  }

  /**
   * Admits waiting reservations in order: one past its person's share is
   * passed over, with the rest of that person's; the first that waits for
   * room alone stops the line until it fits.
   */
  #admit(): void {
    const blocked = new Set<MemoryPerson>();
    for (let index = 0; index < this.#waiting.length; ) {
      const next = this.#waiting[index] as Waiter;
      if (blocked.has(next.person) || !this.#withinShare(next.person, next.bytes)) {
        blocked.add(next.person);
        index++;
        continue;
      }
      if (this.#held + next.bytes > this.#limit) return;
      this.#waiting.splice(index, 1);
      this.#settle(next);
      next.resolve(this.#hold(next.person, next.bytes));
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

/** A reservation refused at its person's share. */
const ownShare = (waitMs: number) =>
  new NoviError(
    "rate-limited",
    "Your open results and downloads already hold as much of this server's memory as one person may. Let a download finish or cancel it, or close a dashboard or tab you no longer need, then try again.",
    { details: { retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)) } },
  );
