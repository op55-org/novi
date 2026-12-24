import { resultRows } from "@novi/core";
import { afterEach, describe, expect, it } from "vitest";
import { type Cluster, startCluster } from "./support/cluster.ts";
import { run } from "./support/cluster-runs.ts";
import { opening, sleep, waitFor } from "./support/waiting.ts";

/**
 * A wait for a place at a busy data source counts against no run's time:
 * neither the run whose execution waited, nor a run that joined that
 * execution while it waited. Each has its deadline moved by the part of
 * the wait it was there for, so a run waiting on another's statement is
 * not refused for time while the statement is still within its own.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/** Each run's time at the source, in milliseconds. */
const LIMIT = 4_000;

describe("a run that joins another's execution while it waits for a place", () => {
  it("has its deadline moved by that wait, as the run it joined has", async () => {
    cluster = await startCluster({
      servers: 1,
      statementLimit: 1,
      runLimits: { timeoutMs: LIMIT, queueWaitMs: 60_000, perUser: 50 },
    });
    const on = cluster;
    const executions = on.servers[0]?.novi.services.pipeline.executions;
    if (!executions) throw new Error("No server.");
    const blocker = opening();
    const shared = opening();
    on.source.hold = (text) => (text.includes("blocker") ? blocker.promise : shared.promise);

    // The source's one place is taken.
    const first = run(on, 0, "analyst", on.native("select 'blocker' as n"));
    await waitFor(() => on.source.running === 1);
    // A run waits for it, and another joins that run's execution while it waits.
    const starter = run(on, 0, "analyst", on.byRegion());
    await waitFor(() => executions.waiters === 2);
    const joiner = run(on, 0, "admin", on.byRegion());
    await waitFor(() => executions.waiters === 3);
    // They wait most of their time for the place; with the tenth of it the statement then takes,
    // more than all of it. A machine that stalls has nine tenths to do it in.
    await sleep(LIMIT * 0.95);
    blocker.open();
    expect((await first).error).toBeNull();
    await waitFor(() => on.source.running === 1);
    await sleep(LIMIT * 0.1);
    shared.open();

    const [started, joined] = await Promise.all([starter, joiner]);
    expect(started.error).toBeNull();
    expect(joined.error).toBeNull();
    if (!started.result || !joined.result) throw new Error("No result.");
    expect(resultRows(joined.result)).toEqual(resultRows(started.result));
    // One statement answered both.
    expect(on.source.received.filter((each) => !each.text.includes("blocker"))).toHaveLength(1);
  });
});
