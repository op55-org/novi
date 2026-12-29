import { afterEach, beforeEach, vi } from "vitest";
import { RunControl } from "../../src/run-control.ts";

/**
 * The pauses a driver makes between two requests (before one is sent again,
 * between two questions how a statement is doing), a twentieth as long: what
 * is asked and how often stays, and only the waiting goes. What bounds an
 * answer, a run or a stop keeps its time. A test file takes them for the
 * module its driver waits by:
 *
 *   vi.mock("node:timers/promises", async (original) =>
 *     (await import("./support/quick-pauses.ts")).quickTimers(await original()),
 *   );
 */
const PACE = 1 / 20;

/** Each pause asked for, in milliseconds, as long as the driver asked: a test empties it, then reads it. */
export const pauses: number[] = [];

const quick = (ms: number) => {
  pauses.push(ms);
  return ms * PACE;
};

/** The first `count` waits of a driver that asks after a statement: the first, and each longer by `growth` up to the longest. */
export function waits(
  count: number,
  { first, growth, longest }: { first: number; growth: number; longest: number },
): number[] {
  const out: number[] = [];
  for (let wait = first; out.length < count; wait = Math.min(longest, wait * growth))
    out.push(wait);
  return out;
}

/** `node:timers/promises` with quick pauses. */
export const quickTimers = (real: typeof import("node:timers/promises")) => {
  const setTimeout = ((ms: number, value: unknown, options: object) =>
    real.setTimeout(quick(ms), value, options)) as typeof real.setTimeout;
  return { ...real, setTimeout, default: { ...real, setTimeout } };
};

/** How long a driver being closed waits for its stops, in milliseconds: nothing else is waited for as long. */
const CLOSE_MS = 5000;

let puttingAway = false;

/**
 * Closes what a test opened, once it is over: stops that nobody confirms are waited for a
 * twentieth as long. A test that closes a connection itself has the whole time, for on a
 * busy machine a stop may take longer than that twentieth to be sent.
 */
export async function putAway(connections: readonly { close(): Promise<void> }[]): Promise<void> {
  puttingAway = true;
  try {
    await Promise.all(connections.map((connection) => connection.close()));
  } finally {
    puttingAway = false;
  }
}

/** A driver's own `pause` made quick, and what a close waits for where a test's connections are put away. */
export const quickPauses = <
  Module extends {
    pause: (ms: number, signal?: AbortSignal) => Promise<void>;
    atMost: (ms: number, work: Promise<unknown>, signal?: AbortSignal) => Promise<void>;
  },
>(
  real: Module,
): Module => ({
  ...real,
  pause: (ms, signal) => real.pause(quick(ms), signal),
  atMost: (ms, work, signal) =>
    real.atMost(puttingAway && ms === CLOSE_MS ? ms * PACE : ms, work, signal),
});

/** How much longer than a run's own limit its engine's is after `shortMargin`, in milliseconds. */
export const MARGIN_MS = 100;

/**
 * Shortens the two seconds a stop that is not confirmed is waited out past its run's limit, in
 * each test of a file; `vi.restoreAllMocks()` gives them back to one.
 */
export function shortMargin(): void {
  const { engineLimit } = RunControl.prototype;
  beforeEach(() => {
    vi.spyOn(RunControl.prototype, "engineLimit").mockImplementation(function (this: RunControl) {
      return Math.max(1, engineLimit.call(this) - 2000 + MARGIN_MS);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
}
