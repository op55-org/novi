import type { TestServer } from "./server.ts";
import { inRounds } from "./waiting.ts";

/** A server whose pipeline is looked at: a test server, or one of a cluster. */
type WithPipeline = Pick<TestServer, "services">;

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
  /** Reservations of result memory, and results asking to grow, waiting. */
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
export function heldNow(server: WithPipeline, people: readonly string[]): Held {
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
export function nothingHeld(server: WithPipeline, people: readonly string[]): Promise<Held> {
  return inRounds(
    () => heldNow(server, people),
    (held) => Object.values(held).every((count) => count === 0),
    "Something is still held after its runs ended",
  );
}
