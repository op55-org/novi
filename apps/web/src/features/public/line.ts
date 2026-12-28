import { isNoviError } from "@novi/core";
import { retryAfterSeconds } from "../../ui/rateLimit.ts";

/** How many cards a page asks for at once: about what is near the window as it opens. */
const AT_ONCE = 12;
/** And once the link was busy: fewer, so all its visitors fit in its line; two, so a slow card leaves a way past it. */
const WHEN_BUSY = 2;
/** How often a card is asked for before it says it is busy. Few: each counts against the link's minute. */
const TRIES = 5;
/** About how long the first wait of a busy card is; each after it is twice the last. */
const FIRST_WAIT_MS = 1000;

/**
 * The cards of a visitor's page in line to be asked for: a few at a time,
 * the nearest to the window first, so what is scrolled to goes before what
 * waits elsewhere. Once the link is too busy for a card the page asks for
 * fewer, and for that card again after a while that grows, and that differs
 * between the visitors who were refused together.
 */
export class CardLine {
  readonly #waiting = new Set<{ element: Element | null; go: () => void }>();
  #asking = 0;
  #most = AT_ONCE;
  #stop = new AbortController();

  /** Asks (`request`) for what `element` shows once its turn comes. Aborting `signal` leaves the line. */
  async ask<T>(
    element: Element | null,
    signal: AbortSignal,
    request: () => Promise<T>,
  ): Promise<T> {
    const ended = AbortSignal.any([signal, this.#stop.signal]);
    for (let tries = 0; ; ) {
      await this.#place(element, ended);
      try {
        for (;;) {
          // A place given in the moment all was dropped is given back unused.
          ended.throwIfAborted();
          tries++;
          try {
            return await request();
          } catch (error) {
            if (!busyNow(error) || tries === TRIES) throw error;
          }
          this.#most = WHEN_BUSY;
          // Of those refused together all but two go back in line, so they do not all ask again.
          if (this.#asking > WHEN_BUSY) break;
          const wait = FIRST_WAIT_MS * 2 ** (tries - 1) * (0.5 + Math.random());
          await until(ended, (go) => {
            const timer = setTimeout(go, wait);
            return () => clearTimeout(timer);
          });
        }
      } finally {
        this.#asking--;
        this.#next();
      }
    }
  }

  /** Lets go of all that waits, with `reason`. What is asked for after it is not affected. */
  drop(reason: unknown): void {
    this.#stop.abort(reason);
    this.#stop = new AbortController();
  }

  /** Waits for a place among those asked for, which is given back by who has it. */
  #place(element: Element | null, ended: AbortSignal): Promise<void> {
    return until(ended, (go) => {
      const waiting = { element, go };
      this.#waiting.add(waiting);
      // Once all that came into view together is in line.
      queueMicrotask(() => this.#next());
      return () => this.#waiting.delete(waiting);
    });
  }

  #next(): void {
    while (this.#asking < this.#most && this.#waiting.size > 0) {
      const [nearest] = [...this.#waiting].sort((a, b) => away(a.element) - away(b.element));
      if (!nearest) return;
      this.#waiting.delete(nearest);
      this.#asking++;
      nearest.go();
    }
  }
}

/** Whether the link's line was full or its turn did not come: not that its minute is used up, which says when it ends. */
const busyNow = (error: unknown): boolean =>
  isNoviError(error) && error.code === "rate-limited" && retryAfterSeconds(error) === null;

/** How far an element is above or below the window, in pixels: 0 within it. */
function away(element: Element | null): number {
  if (!element) return 0;
  const { top, bottom } = element.getBoundingClientRect();
  return Math.max(0, top - window.innerHeight, -bottom);
}

/** Resolves when `start` calls what it is given; rejects when `signal` aborts first, undoing it by what `start` returned. */
function until(signal: AbortSignal, start: (go: () => void) => () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const leave = () => {
      undo();
      reject(signal.reason);
    };
    const undo = start(() => {
      signal.removeEventListener("abort", leave);
      resolve();
    });
    signal.addEventListener("abort", leave, { once: true });
  });
}
