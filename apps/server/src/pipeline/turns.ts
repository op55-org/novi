import { setImmediate as afterWaiting } from "node:timers/promises";
import { NoviError } from "@novi/core";
import { personBusy, type RunLimits } from "./limits.ts";

/** A person's turn to prepare a run. `end` gives it to the next of theirs; calling it again does nothing. */
export interface Turn {
  end(): void;
}

/** What the turns are held to. */
export type TurnLimits = Pick<RunLimits, "perUser" | "userTurnQueueLength" | "queueWaitMs">;

interface Waiter {
  resolve(): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

/**
 * Turns for the work a person's runs do before they take a place at a
 * data source (`RunGate`): loading, judging a draft's cards, resolving,
 * authorizing, compiling, and looking in the cache. That work is the
 * person's own: at most `perUser` of one person's runs do it at once on
 * this server, as many as may hold a place, whatever requests they come
 * in, and the rest wait in that person's line in order of arrival. Nobody
 * else waits in it.
 *
 * | A run that waits | Ends |
 * | --- | --- |
 * | With `userTurnQueueLength` of the person's runs waiting already | Refused at once, `rate-limited` |
 * | Past its run's time to wait for its turn (`queueWaitMs`, every wait of its own together) | Refused, `rate-limited` |
 * | Whose request ended (the person stopped waiting), or on a server stopping | Out of the line, `query-cancelled` |
 *
 * A turn begins only once the server has seen to what else is waiting (a
 * `setImmediate`): with the application database inside the process
 * (PGlite), whose work never waits on anything outside it, one person's
 * runs would otherwise prepare one after another without letting any
 * other request in. Runs of the system take no person's turn and wait for
 * none, but begin alike.
 */
export class PrepareTurns {
  readonly #limits: TurnLimits;
  readonly #lifetime: AbortSignal;
  /** Turns held, by person. */
  readonly #held = new Map<string, number>();
  /** Runs waiting for a turn, by person, oldest first. */
  readonly #lines = new Map<string, Waiter[]>();

  /** `lifetime` is aborted when the server stops: every wait ends then. */
  constructor(limits: TurnLimits, lifetime: AbortSignal) {
    this.#limits = limits;
    this.#lifetime = lifetime;
  }

  /** How many of a person's runs hold a turn. */
  holding(userId: string): number {
    return this.#held.get(userId) ?? 0;
  }

  /** How many of a person's runs wait for a turn. */
  waiting(userId: string): number {
    return this.#lines.get(userId)?.length ?? 0;
  }

  /**
   * Waits for the person's turn (`userId`; null for the system's work)
   * and returns it, to end once the run has taken its place or ended.
   * `signal` is the request's: aborted, the run leaves the line. The wait
   * ends at `waitUntil` (`performance.now()`), if sooner than
   * `queueWaitMs` from now.
   */
  async take(userId: string | null, signal: AbortSignal, waitUntil?: number): Promise<Turn> {
    if (signal.aborted || this.#lifetime.aborted) throw cancelled();
    if (userId === null) {
      await afterWaiting();
      return NO_TURN;
    }
    if (this.#free(userId)) this.#held.set(userId, this.holding(userId) + 1);
    else await this.#wait(userId, signal, waitUntil);
    const turn = this.#turn(userId);
    await afterWaiting();
    if (signal.aborted || this.#lifetime.aborted) {
      turn.end();
      throw cancelled();
    }
    return turn;
  }

  /** Whether a person's turn is free to a newcomer: under the limit, and nobody of theirs waiting. */
  #free(userId: string): boolean {
    return this.holding(userId) < this.#limits.perUser && this.waiting(userId) === 0;
  }

  /** Waits in the person's line until a turn is given to the run (`#next`), or refuses it. */
  #wait(userId: string, signal: AbortSignal, waitUntil: number | undefined): Promise<void> {
    const line = this.#lines.get(userId) ?? [];
    if (line.length >= this.#limits.userTurnQueueLength) throw personBusy(this.#limits);
    const waitMs = Math.min(
      this.#limits.queueWaitMs,
      (waitUntil ?? Number.POSITIVE_INFINITY) - performance.now(),
    );
    if (waitMs <= 0) throw personBusy(this.#limits);
    this.#lines.set(userId, line);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.#leave(userId, waiter, personBusy(this.#limits)), waitMs),
        onAbort: () => this.#leave(userId, waiter, cancelled()),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#lifetime.addEventListener("abort", waiter.onAbort, { once: true });
      line.push(waiter);
    });
  }

  #turn(userId: string): Turn {
    let ended = false;
    return {
      end: () => {
        if (ended) return;
        ended = true;
        const held = this.holding(userId) - 1;
        if (held > 0) this.#held.set(userId, held);
        else this.#held.delete(userId);
        this.#next(userId);
      },
    };
  }

  /** Gives the person's free turns to those waiting, oldest first. */
  #next(userId: string): void {
    const line = this.#lines.get(userId);
    while (line && line.length > 0 && this.holding(userId) < this.#limits.perUser) {
      const waiter = line.shift() as Waiter;
      this.#held.set(userId, this.holding(userId) + 1);
      this.#settle(waiter);
      waiter.resolve();
    }
    if (line?.length === 0) this.#lines.delete(userId);
  }

  #leave(userId: string, waiter: Waiter, error: NoviError): void {
    const line = this.#lines.get(userId);
    const index = line?.indexOf(waiter) ?? -1;
    if (!line || index < 0) return;
    line.splice(index, 1);
    if (line.length === 0) this.#lines.delete(userId);
    this.#settle(waiter);
    waiter.reject(error);
  }

  #settle(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    this.#lifetime.removeEventListener("abort", waiter.onAbort);
  }
}

/** The turn of the system's work, which no one else waits for. */
const NO_TURN: Turn = { end: () => undefined };

const cancelled = (): NoviError => new NoviError("query-cancelled", "The query was cancelled.");
