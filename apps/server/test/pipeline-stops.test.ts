import type { StopOutcome } from "@novi/connectors";
import { describe, expect, it } from "vitest";
import { Stops } from "../src/pipeline/stops.ts";
import { memoryLogger } from "../src/platform/logger.ts";

/**
 * The stops runs send engines: each counted until it settles, and one the
 * engine did not confirm logged with its run, its data source, and why.
 */

const run = { runId: "run-1", datasourceId: "source-1" };

/** A stop that settles when `settle` is called. */
function pending(): { stopped: Promise<StopOutcome>; settle: (outcome: StopOutcome) => void } {
  let settle: (outcome: StopOutcome) => void = () => undefined;
  const stopped = new Promise<StopOutcome>((resolve) => {
    settle = resolve;
  });
  return { stopped, settle };
}

describe("stops sent to engines", () => {
  it("counts a stop until it settles, and logs nothing for one the engine confirmed", async () => {
    const stops = new Stops();
    const logger = memoryLogger();
    const stop = pending();
    const tracked = stops.track(stop.stopped, logger, run);
    expect([stops.sent, stops.open, stops.unconfirmed]).toEqual([1, 1, 0]);
    stop.settle({ confirmed: true });
    expect(await tracked).toEqual({ confirmed: true });
    expect([stops.sent, stops.open, stops.unconfirmed]).toEqual([1, 0, 0]);
    expect(logger.lines).toEqual([]);
  });

  it("counts and logs a stop the engine did not confirm, with why", async () => {
    const stops = new Stops();
    const logger = memoryLogger();
    const reason = "ClickHouse did not answer the request to stop the statement within 5 seconds.";
    await stops.track(Promise.resolve({ confirmed: false, reason }), logger, run);
    await stops.track(Promise.resolve({ confirmed: false, reason }), logger, run);
    expect([stops.sent, stops.open, stops.unconfirmed]).toEqual([2, 0, 2]);
    expect(logger.lines).toHaveLength(2);
    expect(logger.lines[1]).toMatchObject({
      level: "warn",
      msg: "A stopped statement was not confirmed to have ended in its data source.",
      runId: "run-1",
      datasourceId: "source-1",
      reason,
      unconfirmedStops: 2,
    });
  });

  it("takes a stop that rejects, against the contract, as not confirmed", async () => {
    const stops = new Stops();
    const logger = memoryLogger();
    const outcome = await stops.track(Promise.reject(new Error("socket closed")), logger, run);
    expect(outcome).toMatchObject({
      confirmed: false,
      reason: expect.stringMatching(/socket closed/),
    });
    expect([stops.open, stops.unconfirmed]).toEqual([0, 1]);
  });
});
