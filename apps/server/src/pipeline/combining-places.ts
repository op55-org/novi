import { NoviError } from "@novi/core";
import type { RunLimits } from "./limits.ts";

/** What the places to combine are held to. */
export type CombiningLimits = Pick<
  RunLimits,
  "combineAtOnce" | "queueLength" | "userQueueLength" | "queueWaitMs"
>;

interface Waiter {
  person: string;
  resolve(release: () => void): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  onAbort: () => void;
}

/** The person the system's work counts as: one more person, held to a person's share. */
const SYSTEM = "";

/**
 * The combining steps this server runs at once (`RunLimits.combineAtOnce`),
 * each in a database of its own with at most `combineMemoryBytes`: so the
 * memory combining takes is bounded beside the results the server holds.
 * A run asks for a place only once every input of its question has ended
 * and given back its place at its source and at its person's limit, so it
 * holds no place while it waits for this one.
 *
 * A place is a person's, as a place at a data source is (`RunGate`):
 *
 * | Rule | |
 * | --- | --- |
 * | A person's share | At most every place but one, and at least one: two tabs of one person never hold every place |
 * | The line | One line for each person, in order of arrival; a free place goes to the people waiting in turn, not to the oldest request |
 * | Its length | `queueLength` runs in all, and `userQueueLength` of one person's; a run past either is refused at once |
 * | A wait | Within the run's wait for a turn (`waitUntil`), then refused |
 *
 * A refusal says the server is combining for others only when others hold
 * the places; a person who holds their own share is told so. The system's
 * work counts as one more person.
 */
export class CombiningPlaces {
  readonly #limits: CombiningLimits;
  readonly #limit: number;
  /** Places held, by person. */
  readonly #held = new Map<string, number>();
  /** Runs waiting, by person, oldest first. */
  readonly #lines = new Map<string, Waiter[]>();
  /** The people waiting, in the order they are next given a place. */
  readonly #turns: string[] = [];
  #taken = 0;
  #waiting = 0;

  constructor(limits: CombiningLimits) {
    this.#limits = limits;
    this.#limit = Math.max(1, limits.combineAtOnce);
  }

  /** The most places one person holds at once: every place but one, and at least one. */
  get share(): number {
    return Math.max(1, this.#limit - 1);
  }

  /** The places taken now. */
  get taken(): number {
    return this.#taken;
  }

  /** The runs waiting for a place now. */
  get waiting(): number {
    return this.#waiting;
  }

  /** The places a person (`null`: the system) holds now. */
  holding(person: string | null): number {
    return this.#held.get(person ?? SYSTEM) ?? 0;
  }

  /** The runs of a person (`null`: the system) waiting for a place now. */
  waitingFor(person: string | null): number {
    return this.#lines.get(person ?? SYSTEM)?.length ?? 0;
  }

  /**
   * A place for a run of `person` (`null` for the system's work), given
   * back by calling what it resolves to, once. `waitUntil` (as
   * `performance.now()`) is when the run's wait for its turn ends.
   */
  async enter(person: string | null, signal: AbortSignal, waitUntil: number): Promise<() => void> {
    const who = person ?? SYSTEM;
    if (signal.aborted) throw cancelled();
    if (this.#taken < this.#limit && this.#free(who) && this.waitingFor(who) === 0) {
      return this.#take(who);
    }
    if (this.waitingFor(who) >= this.#limits.userQueueLength) throw this.#refusal(who, true);
    if (this.#waiting >= this.#limits.queueLength) throw this.#refusal(who);
    const waitMs = waitUntil - performance.now();
    if (waitMs <= 0) throw this.#refusal(who);
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        person: who,
        resolve,
        reject,
        signal,
        timer: setTimeout(() => this.#leave(waiter, this.#refusal(who)), waitMs),
        onAbort: () => this.#leave(waiter, cancelled()),
      };
      waiter.timer.unref?.();
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      const line = this.#lines.get(who);
      if (line === undefined) {
        this.#lines.set(who, [waiter]);
        this.#turns.push(who);
      } else line.push(waiter);
      this.#waiting++;
    });
  }

  /** Whether a person holds less than their share. */
  #free(person: string): boolean {
    return (this.#held.get(person) ?? 0) < this.share;
  }

  #take(person: string): () => void {
    this.#taken++;
    this.#held.set(person, (this.#held.get(person) ?? 0) + 1);
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.#taken--;
      const held = (this.#held.get(person) ?? 1) - 1;
      if (held > 0) this.#held.set(person, held);
      else this.#held.delete(person);
      this.#admit();
    };
  }

  /** Gives free places to the people waiting, in turn, each within their share. */
  #admit(): void {
    while (this.#taken < this.#limit) {
      const at = this.#turns.findIndex((person) => this.#free(person));
      if (at < 0) return;
      const person = this.#turns[at] as string;
      const line = this.#lines.get(person) as Waiter[];
      const next = line.shift() as Waiter;
      this.#waiting--;
      // The person goes to the back of the turns, or out of them with nobody left waiting.
      this.#turns.splice(at, 1);
      if (line.length > 0) this.#turns.push(person);
      else this.#lines.delete(person);
      clearTimeout(next.timer);
      next.signal.removeEventListener("abort", next.onAbort);
      next.resolve(this.#take(person));
    }
  }

  #leave(waiter: Waiter, error: NoviError): void {
    const line = this.#lines.get(waiter.person);
    const index = line?.indexOf(waiter) ?? -1;
    if (line === undefined || index < 0) return;
    line.splice(index, 1);
    this.#waiting--;
    if (line.length === 0) {
      this.#lines.delete(waiter.person);
      this.#turns.splice(this.#turns.indexOf(waiter.person), 1);
    }
    clearTimeout(waiter.timer);
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(error);
  }

  /**
   * Why a run of `person` gets no place: they hold their share, or their
   * own line is full (`ownLine`); otherwise others are combining.
   */
  #refusal(person: string, ownLine = false): NoviError {
    const details = {
      retryAfterSeconds: Math.max(1, Math.ceil(this.#limits.queueWaitMs / 1000)),
    };
    if (ownLine || !this.#free(person)) {
      const share = this.share;
      return new NoviError(
        "rate-limited",
        share === 1
          ? "You already have a question combining data sources on this server. Wait for it to finish, or close a dashboard or tab you no longer need, then try again."
          : `You already have ${share} questions combining data sources on this server. Wait for one to finish, or close a dashboard or tab you no longer need, then try again.`,
        { details },
      );
    }
    return new NoviError(
      "rate-limited",
      "The server is busy combining data sources for other questions. Try again in a moment.",
      { details },
    );
  }
}

const cancelled = () => new NoviError("query-cancelled", "The query was cancelled.");
