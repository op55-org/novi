import { afterEach, describe, expect, it } from "vitest";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { open, opening, run, sleep, waitFor } from "./support/cluster-runs.ts";

/**
 * A statement stopped on an engine with no time limit of its own, which
 * cannot confirm a stop: the engine may run it on until the run's own time
 * limit and its margin have passed, and the run's place is held until then
 * (`StopOutcome`). On two servers sharing the source's limit:
 *
 * - another server's run waits for that place, and the source never runs
 *   more than its limit;
 * - that wait is the run's own, counted against its time for a turn like
 *   any wait for a place at a busy source;
 * - a server that stops holds the place while it drains (at most
 *   `STOP_DRAIN_MS`), then gives it back, saying so, as it cannot hold a
 *   place once it is gone: a run waiting on its statement takes it over.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/** Two servers on one source of one place, whose stops are waited out; its first statement waits. */
async function withStops(
  database: (typeof CLUSTER_DATABASES)[number],
  runLimits: { timeoutMs: number; queueWaitMs: number },
) {
  cluster = await startCluster({
    database,
    servers: 2,
    statementLimit: 1,
    delayMs: 20,
    signals: "bus",
    runLimits: { perUser: 50, ...runLimits },
  });
  const on = cluster;
  on.source.stops = "waited out";
  // The first statement runs until it is stopped; how many stops were open as each other began.
  const openStops = new Map<string, number>();
  let first = true;
  on.source.hold = (text) => {
    openStops.set(text, on.source.lingering);
    if (!first) return null;
    first = false;
    return new Promise<void>(() => {});
  };
  return { on, openStops };
}

for (const database of CLUSTER_DATABASES) {
  describe(`a stop waited out on an engine with no time limit, two servers on ${database}`, () => {
    it("keeps its place until the stop settles: another server's run waits for it", {
      timeout: 60_000,
    }, async () => {
      const { on, openStops } = await withStops(database, {
        timeoutMs: 3_000,
        queueWaitMs: 60_000,
      });
      const reader = await open(on, 0, "analyst", on.native("select 'stopped' as n"));
      await waitFor(() => on.source.running === 1);
      // The stopped statement's place is held until its limit and margin (2 s) have passed;
      // the next run is asked more than the margin later, so its own limit outlasts the wait.
      await sleep(2_500);
      // The person leaves: the statement is stopped, and the engine cannot say it ended.
      await reader.cancel();
      await waitFor(() => on.source.lingering === 1);
      const next = on.native("select 'next' as n");
      const answer = await run(on, 1, "analyst", next);
      expect(answer.error).toBeNull();
      // It began only once the stop had settled, and never beside the stopped statement.
      expect(openStops.get(next.type === "native" ? next.text : "")).toBe(0);
      expect(on.source.peak).toBe(1);
      expect(on.servers[0]?.novi.services.pipeline.stops.unconfirmed).toBe(1);
    });

    it("counts a wait for that place as the run's own: past its time for a turn it is refused as busy", {
      timeout: 60_000,
    }, async () => {
      const { on } = await withStops(database, { timeoutMs: 20_000, queueWaitMs: 1_000 });
      const reader = await open(on, 0, "analyst", on.native("select 'stopped' as n"));
      await waitFor(() => on.source.running === 1);
      await reader.cancel();
      await waitFor(() => on.source.lingering === 1);
      const answer = await run(on, 1, "analyst", on.native("select 'next' as n"));
      expect(answer.error?.code).toBe("rate-limited");
      // Refused while the place was still held for the stopped statement, which ran alone.
      expect(on.source.lingering).toBe(1);
      expect(on.source.received).toHaveLength(1);
    });

    it("gives the place back when its server stops, saying so, and a run waiting on it takes the statement over", {
      timeout: 60_000,
    }, async () => {
      const { on, openStops } = await withStops(database, {
        timeoutMs: 20_000,
        queueWaitMs: 30_000,
      });
      const query = on.native("select 'a long report' as n");
      const runner = run(on, 0, "analyst", query).catch(() => null);
      await waitFor(() => on.source.running === 1);
      // A run on server 1 waits on server 0's statement.
      const waiter = run(on, 1, "admin", query);
      await waitFor(() => (on.servers[1]?.novi.services.pipeline.executions.waiters ?? 0) === 1);
      const stopped = opening();
      void on.retire(0).then(stopped.open);
      await stopped.promise;
      // Server 0 stopped without waiting out its statement's limit: the stop is still open.
      expect(on.source.lingering).toBe(1);
      expect(
        on.servers[0]?.logs.lines.some(
          (line) =>
            line.msg ===
            "A stopping server gave back its places at data sources while statements it started may still run there.",
        ),
      ).toBe(true);
      const answer = await waiter;
      await runner;
      expect(answer.error).toBeNull();
      // The waiter ran the statement itself beside the one stopped, which the engine may still
      // run: the exception to the limit a server that stops or dies makes, as stated.
      expect(on.source.received).toHaveLength(2);
      expect(openStops.get(query.type === "native" ? query.text : "")).toBe(1);
      expect(on.source.peak).toBe(2);
    });
  });
}
