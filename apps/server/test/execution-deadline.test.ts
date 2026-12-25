import { resultRows } from "@novi/core";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

/** Each run's time at the source, in milliseconds: far more than a busy machine takes to ask. */
const LIMIT = 60_000;

describe("a run that joins another's execution while it waits for a place", () => {
  it("has its deadline moved by that wait, as the run it joined has", async () => {
    cluster = await startCluster({
      servers: 1,
      statementLimit: 1,
      runLimits: { timeoutMs: LIMIT, queueWaitMs: 600_000, perUser: 50 },
    });
    const on = cluster;
    const services = on.servers[0]?.novi.services;
    if (!services?.membership) throw new Error("No server.");
    const { membership } = services;
    const { executions, gate } = services.pipeline;
    const shared = opening();
    on.source.hold = () => shared.promise;

    // The source's one place is held by the test itself, which has no time of its own to run out.
    const leave = await gate.enter(
      { userId: null, source: { id: on.datasourceId, limit: 1 }, workClass: "question" },
      { signal: new AbortController().signal },
    );
    // A run waits for it, and another joins that run's execution while it waits.
    const starter = run(on, 0, "analyst", on.byRegion());
    await waitFor(() => gate.waiting(`source:${on.datasourceId}`) === 1);
    const joiner = run(on, 0, "admin", on.byRegion());
    await waitFor(() => executions.waiters === 2);
    expect(on.source.received).toHaveLength(0);

    // They wait twice a run's whole time, by the clock deadlines are read on.
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + 2 * LIMIT);
    // A server whose clock went on that far runs nothing until its next heartbeat.
    await waitFor(() => membership.current);
    leave();
    await waitFor(() => on.source.running === 1);
    // A deadline that was not moved is past, its timer due: timers fire in order, so before this one.
    await sleep(1);
    shared.open();

    const [started, joined] = await Promise.all([starter, joiner]);
    expect(started.error).toBeNull();
    expect(joined.error).toBeNull();
    if (!started.result || !joined.result) throw new Error("No result.");
    expect(resultRows(joined.result)).toEqual(resultRows(started.result));
    // One statement answered both.
    expect(on.source.received).toHaveLength(1);
  });
});
