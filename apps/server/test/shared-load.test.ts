import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CLUSTER_TIMING } from "../src/jobs/servers.ts";
import {
  type Cluster,
  type ClusterOptions,
  ON_POSTGRES,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import { type Answer, run } from "./support/cluster-runs.ts";
import { opening, sleep, waitFor } from "./support/waiting.ts";

/**
 * A source's statement limit across three servers under load: kept while
 * rebalances commit late, and its places moving between the servers at
 * the timings Novi ships with.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

const ON = [
  { kind: "pglite" as const, title: "on PGlite", skip: false },
  {
    kind: "postgres" as const,
    title: ON_POSTGRES,
    skip: POSTGRES_URL === null,
  },
];

for (const { kind, title, skip } of ON) {
  /** A cluster on this block's database. */
  const start = (options: ClusterOptions) => startCluster({ ...options, database: kind });

  describe.skipIf(skip)(`the limit under light, bursty load, ${title}`, () => {
    const REBALANCES = 60;
    it.each([
      { signals: "none" as const, how: "looking on their own" },
      { signals: "bus" as const, how: "signalled" },
    ])("keeps the limit while rebalances commit late, three servers $how", async ({ signals }) => {
      const LIMIT = 3;
      cluster = await start({
        servers: 3,
        statementLimit: LIMIT,
        delayMs: 40,
        signals,
        // Leases no stall of a busy machine outlasts: a server whose row lapsed is not counted
        // (a stated exception to the limit), which is not what this test is about.
        timing: { leaseMs: 30_000 },
        runLimits: { perUser: 50, userQueueLength: 200, queueLength: 200, queueWaitMs: 30_000 },
      });
      const on = cluster;
      // The window the cap is for: from the snapshot of what runs, taken holding the source's
      // lock, until the row that says what is held is committed. A rebalance's transaction is
      // late there, after its writes and before its commit.
      let late = 0;
      for (const server of on.servers) {
        type Work = (tx: unknown) => Promise<unknown>;
        const db = server.database.db as unknown as {
          transaction: (work: Work, ...rest: unknown[]) => Promise<unknown>;
        };
        const original = db.transaction;
        db.transaction = (work: Work, ...rest: unknown[]) => {
          if (!(new Error().stack ?? "").includes("pipeline/shares.ts")) {
            return original.call(db, work, ...rest);
          }
          const delayed: Work = async (tx) => {
            const result = await work(tx);
            await sleep(5);
            late++;
            return result;
          };
          return original.call(db, delayed, ...rest);
        };
      }
      // The first statements stand at the source until as many do as may: the limit is reached
      // however slow the machine, and kept from there on.
      const full = opening();
      on.source.hold = () => full.promise;
      let next = 0;
      // As much load as it takes to have so many rebalances commit under it.
      const worker = async (server: number) => {
        while (late < REBALANCES) {
          // Idle a little over the time a place is kept before it is given back, then a burst.
          await sleep(90 + Math.random() * 60);
          const burst = 1 + Math.floor(Math.random() * 3);
          await Promise.all(
            Array.from({ length: burst }, () =>
              run(on, server, "analyst", on.native(`select ${next++} as n`)).catch(() => null),
            ),
          );
        }
      };
      const working = [0, 1, 2, 0, 1, 2].map(worker);
      await waitFor(() => on.source.running >= LIMIT, "as many statements as may run at once");
      full.open();
      await Promise.all(working);
      expect(on.source.peak).toBe(LIMIT);
    });
  });

  /**
   * Places moving at the timings Novi ships with: three servers, each with
   * people asking one 20 ms question after another, five each. What is
   * held does not depend on how fast the machine is:
   *
   * - every run is answered, none refused as busy;
   * - the source never runs more than its limit;
   * - places keep moving: while a run waits at the gate for a place, the
   *   other servers start at most twice as many statements as their places
   *   for each run of its server's ahead of it and itself (`rounds`: the
   *   division serves the longest-waiting server first), and its own
   *   server's heartbeat comes at most `BEATS` times (a run waits about a heartbeat at most, the bound
   *   stated in the architecture, with room for a busy machine).
   */
  describe.skipIf(skip)(`places moving between servers at the shipped timings, ${title}`, () => {
    const RUNS = 5;
    const BEATS = 3;
    /** The most statements other servers may start while one run waits. */
    const rounds = (limit: number, people: number) => 2 * 2 * limit * people;

    /** `askers` asking `RUNS` questions each, one after another, on `on`. */
    async function ask(on: Cluster, askers: number[]) {
      const beats = on.servers.map(() => 0);
      const startedBy = on.servers.map(() => 0);
      const othersOf = (server: number) =>
        startedBy.reduce((sum, count, index) => (index === server ? sum : sum + count), 0);
      // What each run waited through at the gate, from asking for a place until it had one:
      // the statements the other servers started, and its own server's heartbeats.
      const waited: { rounds: number; beats: number }[] = [];
      for (const [index, server] of on.servers.entries()) {
        server.novi.services.membership?.onBeat(async () => {
          beats[index] = (beats[index] ?? 0) + 1;
        });
        const gate = server.novi.services.pipeline.gate;
        const enter = gate.enter.bind(gate);
        gate.enter = async (admission, options) => {
          const others = othersOf(index);
          const beat = beats[index] ?? 0;
          const release = await enter(admission, options);
          waited.push({ rounds: othersOf(index) - others, beats: (beats[index] ?? 0) - beat });
          return release;
        };
      }
      const serverOf = new Map<string, number>();
      on.source.hold = (text) => {
        const server = serverOf.get(text);
        if (server !== undefined) startedBy[server] = (startedBy[server] ?? 0) + 1;
        return null;
      };
      const answers: Answer[] = [];
      let next = 0;
      await Promise.all(
        askers.map(async (server) => {
          for (let count = 0; count < RUNS; count++) {
            const text = `select ${next++} as n`;
            serverOf.set(text, server);
            answers.push(await run(on, server, "analyst", on.native(text)));
          }
        }),
      );
      return { answers, waited };
    }

    it.each([
      { limit: 1, people: 3 },
      { limit: 2, people: 1 },
    ])("limit $limit, three servers, $people asking on each", async ({ limit, people }) => {
      const askers = Array.from({ length: 3 * people }, (_, index) => index % 3);
      cluster = await start({
        servers: 3,
        statementLimit: limit,
        delayMs: 20,
        signals: "bus",
        timing: DEFAULT_CLUSTER_TIMING,
        runLimits: { perUser: 50 },
      });
      const { answers, waited } = await ask(cluster, askers);
      const most = (key: "rounds" | "beats") => Math.max(0, ...waited.map((each) => each[key]));
      expect(answers.filter((answer) => answer.error !== null)).toEqual([]);
      expect(waited).toHaveLength(askers.length * RUNS);
      expect(cluster.source.peak).toBeLessThanOrEqual(limit);
      expect(most("rounds")).toBeLessThanOrEqual(rounds(limit, people));
      expect(most("beats")).toBeLessThanOrEqual(BEATS);
    });
  });
}
