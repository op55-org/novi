/**
 * Reads that screens ask for one thing at a time and the page sends
 * together: a table of each card, a question of each card. Everything
 * asked for in one moment goes in one request (or as few as the route's
 * limit allows), and each asker gets the answer, or the refusal, of the
 * thing it asked for.
 */

/** One thing asked for, until its answer comes. */
interface Waiter<What, Answer> {
  what: What;
  resolve: (answer: Answer) => void;
  reject: (error: unknown) => void;
  /** Its reader left: it is not answered, and a request it alone waits for is stopped. */
  gone: boolean;
  onGone?: () => void;
}

export interface GatheredReadsOptions<What, Answer> {
  /** The most things one request may ask for. */
  most: number;
  /** What tells one thing from another; asked for twice in one moment, it is read once. */
  keyOf: (what: What) => string;
  /**
   * Sends one request for things that differ, and gives back what says the
   * answer of each: it returns the answer, or throws why there is none.
   */
  ask: (what: What[], signal: AbortSignal) => Promise<(what: What) => Answer>;
}

/** Why a read was stopped, as its signal says. */
export function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The read was stopped.", "AbortError");
}

/**
 * Gathers what is asked for in one moment into requests of at most `most`.
 * A request whose every waiter left is stopped.
 */
export class GatheredReads<What, Answer> {
  readonly #options: GatheredReadsOptions<What, Answer>;
  #queued: Waiter<What, Answer>[] = [];
  #scheduled = false;

  constructor(options: GatheredReadsOptions<What, Answer>) {
    this.#options = options;
  }

  read(what: What, signal?: AbortSignal): Promise<Answer> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      const waiter: Waiter<What, Answer> = { what, resolve, reject, gone: false };
      signal?.addEventListener(
        "abort",
        () => {
          waiter.gone = true;
          reject(abortReason(signal));
          waiter.onGone?.();
        },
        { once: true },
      );
      this.#queued.push(waiter);
      if (!this.#scheduled) {
        this.#scheduled = true;
        // Everything a render asks for is asked for before this runs.
        setTimeout(() => this.#flush(), 0);
      }
    });
  }

  #flush(): void {
    this.#scheduled = false;
    const queued = this.#queued;
    this.#queued = [];
    const byKey = new Map<string, Waiter<What, Answer>[]>();
    for (const waiter of queued) {
      if (waiter.gone) continue;
      const key = this.#options.keyOf(waiter.what);
      byKey.set(key, [...(byKey.get(key) ?? []), waiter]);
    }
    const groups = [...byKey.values()];
    for (let start = 0; start < groups.length; start += this.#options.most) {
      this.#request(groups.slice(start, start + this.#options.most));
    }
  }

  /** One request for what `groups` wait for, each group the waiters of one thing. */
  #request(groups: Waiter<What, Answer>[][]): void {
    const controller = new AbortController();
    const waiters = groups.flat();
    const leave = () => {
      if (waiters.every((waiter) => waiter.gone)) controller.abort();
    };
    for (const waiter of waiters) waiter.onGone = leave;
    const asked = groups.flatMap((group) => (group[0] ? [group[0].what] : []));
    this.#options.ask(asked, controller.signal).then(
      (answerOf) => {
        for (const waiter of waiters) {
          if (waiter.gone) continue;
          try {
            waiter.resolve(answerOf(waiter.what));
          } catch (error) {
            waiter.reject(error);
          }
        }
      },
      (error: unknown) => {
        for (const waiter of waiters) if (!waiter.gone) waiter.reject(error);
      },
    );
  }
}
