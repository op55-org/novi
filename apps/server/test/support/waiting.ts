/**
 * How a test waits: for what it expects, looked for in rounds, never for a
 * time it takes to be enough. A busy machine makes a round longer, so it
 * makes a test slower and fails none.
 */

import { setTimeout as pause } from "node:timers/promises";

/** Rounds looked before what never comes is given up: two minutes at the least. */
const ROUNDS = 24_000;

/**
 * Reads `read` in rounds of 5 ms until `settled` says it has come, and
 * returns it. Fails if it never comes, with `what` and the value as it was
 * last read.
 */
export async function inRounds<T>(
  read: () => T | Promise<T>,
  settled: (value: T) => boolean,
  what: string,
): Promise<T> {
  let value = await read();
  for (let round = 0; round < ROUNDS; round++) {
    if (settled(value)) return value;
    // Node's own timer, which goes on where a test holds the global ones.
    await pause(5);
    value = await read();
  }
  throw new Error(`${what}: ${JSON.stringify(value)}.`);
}

/** Waits, in rounds, until `check` holds. Fails if it never does, saying `what` never came. */
export async function waitFor(
  check: () => boolean | Promise<boolean>,
  what = "what the test waits for",
): Promise<void> {
  await inRounds(check, (holds) => holds, `Never came: ${what}`);
}

/**
 * What `work` comes to, given up after `rounds` of a timer of 100 ms, saying
 * `what` did not come: for what must come soon, where waiting on for it
 * would keep the test from ending what it started.
 */
export function soon<T>(work: Promise<T>, what: string, rounds = 100): Promise<T> {
  let over = false;
  const late = async (): Promise<never> => {
    for (let round = 0; round < rounds && !over; round++) await pause(100);
    throw new Error(`Did not come within ${rounds} rounds of 100 ms: ${what}.`);
  };
  return Promise.race([work, late()]).finally(() => {
    over = true;
  });
}

/**
 * Counts from now on how often a timer of this process comes round, once
 * every `everyMs` at the soonest; what it returns ends the count and says
 * it. It is for how soon something came: a process the machine gives no
 * time counts nothing, and its other timers wait as long, so what one of
 * them bounds comes within as many rounds on a busy machine.
 */
export function counting(everyMs: number): () => number {
  let rounds = 0;
  const timer = setInterval(() => {
    rounds++;
  }, everyMs);
  return () => {
    clearInterval(timer);
    return rounds;
  };
}

/** Lets `ms` pass: for what must not happen meanwhile, or a time the test itself is about. */
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A promise and what resolves it. */
export function opening(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Whether a promise has settled after the event loop has turned twice. */
export async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  const settle = () => {
    done = true;
  };
  promise.then(settle, settle);
  for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
}
