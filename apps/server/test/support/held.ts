import type { TestServer } from "./server.ts";

/** What a server holds for runs: each count is 0 once their teardown has ended. */
export interface Held {
  /** Executions running. */
  executions: number;
  /** Places to combine taken, and runs waiting for one. */
  combining: number;
  /** Bytes of the server's result memory reserved. */
  memory: number;
  /** Reservations of result memory waiting. */
  memoryWaiting: number;
  /** Places of `people`, taken or waited for. */
  places: number;
}

/** What `server` holds for runs now, `people`'s places among it. */
export function heldNow(server: TestServer, people: readonly string[]): Held {
  const { executions, combining, memory, gate } = server.services.pipeline;
  return {
    executions: executions.size,
    combining: combining.taken + combining.waiting,
    memory: memory.held,
    memoryWaiting: memory.waiting,
    places: people.reduce(
      (sum, id) => sum + gate.running(`user:${id}`) + gate.waiting(`user:${id}`),
      0,
    ),
  };
}

/**
 * Waits, in rounds, until `server` holds nothing for runs (a stopped
 * statement's teardown, or an engine's interrupt, may land a little after
 * its run ended), and returns what it holds then. Fails if that never
 * comes, with what was still held.
 */
export async function nothingHeld(server: TestServer, people: readonly string[]): Promise<Held> {
  let held = heldNow(server, people);
  for (let round = 0; round < 3_000; round++) {
    if (Object.values(held).every((count) => count === 0)) return held;
    await new Promise((resolve) => setTimeout(resolve, 5));
    held = heldNow(server, people);
  }
  throw new Error(`Something is still held after its runs ended: ${JSON.stringify(held)}.`);
}
