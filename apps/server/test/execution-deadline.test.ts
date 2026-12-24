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
    const pipeline = on.servers[0]?.novi.services.pipeline;
    if (!pipeline) throw new Error("No server.");
    const { executions, gate } = pipeline;
    const inLine = (runs: number) =>
      waitFor(() => gate.waiting(`source:${on.datasourceId}`) === runs, `${runs} runs in line`);
    const turns = [opening(), opening(), opening(), opening()];
    const shared = opening();
    on.source.hold = (text) =>
      turns.find((_, n) => text.includes(`turn ${n}`))?.promise ?? shared.promise;

    // The source's one place is taken, and three runs more wait for it in turn.
    const ahead: ReturnType<typeof run>[] = [];
    for (const n of turns.keys()) {
      ahead.push(run(on, 0, "analyst", on.native(`select 'turn ${n}' as n`)));
      if (n === 0) await waitFor(() => on.source.running === 1);
      else await inLine(n);
    }
    // A run waits behind them, and another joins that run's execution while it waits.
    const starter = run(on, 0, "analyst", on.byRegion());
    await inLine(turns.length);
    const joiner = run(on, 0, "admin", on.byRegion());
    await waitFor(() => executions.waiters === turns.length + 2);
    // Together the four take more than a run's whole time, each no more than a third of its own:
    // a machine that stalls has the rest.
    for (const [n, turn] of turns.entries()) {
      await waitFor(() => on.source.received.some((each) => each.text.includes(`turn ${n}`)));
      await sleep(LIMIT * 0.3);
      turn.open();
      expect((await ahead[n])?.error).toBeNull();
    }
    await waitFor(() => on.source.received.length === turns.length + 1);
    // Long enough for a time that was not moved to run out.
    await sleep(LIMIT * 0.1);
    shared.open();

    const [started, joined] = await Promise.all([starter, joiner]);
    expect(started.error).toBeNull();
    expect(joined.error).toBeNull();
    if (!started.result || !joined.result) throw new Error("No result.");
    expect(resultRows(joined.result)).toEqual(resultRows(started.result));
    // One statement answered both.
    expect(on.source.received).toHaveLength(turns.length + 1);
  });
});
