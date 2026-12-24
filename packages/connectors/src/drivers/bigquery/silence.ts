import type { Readable } from "node:stream";

/** How long one request may go without an answer beginning, or the answer without its next bytes. */
export const SILENCE_MS = 60_000;

/** An answer that began and stopped coming, with the code of a connection that got none. */
export class StalledAnswer extends Error {
  readonly code = "ETIMEDOUT";
}

/**
 * The pieces of an answer as its reader asks for them; one that stops
 * coming ends with a `StalledAnswer`. Only the wait for a piece is counted,
 * never the time its reader takes before it asks for the next.
 */
export async function* whileItComes(answer: Readable): AsyncGenerator<Buffer, void, undefined> {
  const stalled = () => answer.destroy(new StalledAnswer("The answer stopped."));
  let silent = setTimeout(stalled, SILENCE_MS);
  try {
    for await (const piece of answer as AsyncIterable<Buffer>) {
      clearTimeout(silent);
      yield piece;
      silent = setTimeout(stalled, SILENCE_MS);
    }
  } finally {
    clearTimeout(silent);
  }
}
