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

/** That each pause since `pauses` was emptied was at least as long as the one before it, and the last longer than the first. */
export function growing(): boolean {
  return (
    pauses.every((ms, index) => ms >= (pauses[index - 1] ?? 0)) &&
    (pauses.at(-1) ?? 0) > (pauses[0] ?? 0)
  );
}

/** `node:timers/promises` with quick pauses. */
export const quickTimers = (real: typeof import("node:timers/promises")) => {
  const setTimeout = ((ms: number, value: unknown, options: object) =>
    real.setTimeout(quick(ms), value, options)) as typeof real.setTimeout;
  return { ...real, setTimeout, default: { ...real, setTimeout } };
};

/** How long a driver being closed waits for its stops, in milliseconds: nothing else is waited for as long. */
const CLOSE_MS = 5000;

/** A driver's own `pause` made quick, and what a close waits for stops nobody confirms. */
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
  atMost: (ms, work, signal) => real.atMost(ms === CLOSE_MS ? ms * PACE : ms, work, signal),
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
