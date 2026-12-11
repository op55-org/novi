import type { TestServer } from "./server.ts";

/** What a server holds for runs: each count is 0 once their teardown has ended. */
export interface Held {
  /** Executions running. */
  executions: number;
  /** Runs waiting on executions. */
  waiters: number;
  /** Places to combine taken, and runs waiting for one. */
  combining: number;
  /** Bytes of the server's result memory reserved. */
  memory: number;
  /** Reservations of result memory waiting. */
  memoryWaiting: number;
  /** Places of `people`, taken or waited for. */
  places: number;
  /** Turns to prepare of `people`, taken or waited for. */
  turns: number;
}

/** What a server holds for runs once they have all ended. */
export const NOTHING: Held = {
  executions: 0,
  waiters: 0,
  combining: 0,
  memory: 0,
  memoryWaiting: 0,
  places: 0,
  turns: 0,
};

/** What `server` holds for runs now, `people`'s places and turns among it. */
export function heldNow(server: TestServer, people: readonly string[]): Held {
  const { executions, combining, memory, gate, turns } = server.services.pipeline;
  return {
    executions: executions.size,
    waiters: executions.waiters,
    combining: combining.taken + combining.waiting,
    memory: memory.held,
    memoryWaiting: memory.waiting,
    places: people.reduce(
      (sum, id) => sum + gate.running(`user:${id}`) + gate.waiting(`user:${id}`),
      0,
    ),
    turns: people.reduce((sum, id) => sum + turns.holding(id) + turns.waiting(id), 0),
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
