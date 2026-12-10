import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { servers, sourceShares } from "../src/db/schema.ts";
import { DEFAULT_CLUSTER_TIMING, fencedAfterMs } from "../src/jobs/servers.ts";
import { SHARES_LOCK_TIMEOUT_MS } from "../src/pipeline/shares.ts";
import {
  type Cluster,
  type ClusterOptions,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import {
  type Answer,
  open,
  opening,
  rebalanceBegins,
  run,
  sleep,
  waitFor,
  writesShares,
} from "./support/cluster-runs.ts";
import type { Stage } from "./support/stage.ts";

/**
 * A source's statement limit across servers, where a round trip to the
 * application database or a wait for a lock falls between two steps of a
 * server: the places a server is giving back, the snapshot of what it runs,
 * the source's lock, its heartbeat while a rebalance waits, when it counts
 * as current, and how fast places move between servers at the timings
 * Novi ships with. PGlite runs one statement at a time; the tests hold
 * statements, or let transactions interleave (`support/stage.ts`), where
 * PostgreSQL would let other servers' statements in.
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

/** A statement that waits at the source until its gate opens; once the test is done, none waits. */
function gated(on: Cluster) {
  const gates = new Map<string, ReturnType<typeof opening>>();
  let open = false;
  on.source.hold = (text) => {
    if (open) return null;
    const gate = opening();
    gates.set(text, gate);
    return gate.promise;
  };
  return {
    open: (text: string) => gates.get(text)?.open(),
    openAll() {
      open = true;
      for (const gate of gates.values()) gate.open();
    },
  };
}

/** The rows of `source_shares`, as the other servers read them. */
async function shares(on: Cluster) {
  return on.db
    .select({ server: sourceShares.serverId, held: sourceShares.held, wanted: sourceShares.wanted })
    .from(sourceShares)
    .where(eq(sourceShares.workClass, "question"));
}

describe("a server giving back a place", () => {
  it("starts nothing on it while the return is on its way", {
    timeout: 60_000,
  }, async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      // Long heartbeats, so only the rebalances this test causes happen.
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 20_000 },
    });
    const on = cluster;
    const gates = gated(on);
    // Server 0 runs two statements: it holds both places.
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    const b = run(on, 0, "analyst", on.native("select 'b' as n"));
    await waitFor(() => on.source.running === 2);
    // Its next rebalance gives the idle place back: held before its transaction begins.
    const held = on.servers[0]?.stage.hold(rebalanceBegins);
    gates.open("select 'a' as n");
    await a;
    await held?.reached;
    // A run arriving meanwhile, and the commit after it.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await sleep(100);
    held?.release();
    await sleep(200);
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await sleep(500);
    const rows = await shares(on);
    const running = on.source.running;
    gates.openAll();
    await Promise.all([b, c, d]);
    expect(running).toBeLessThanOrEqual(LIMIT);
    expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
    // What the rows say the servers hold covers what ran.
    expect(rows.reduce((sum, row) => sum + row.held, 0)).toBeGreaterThanOrEqual(running);
  });

  it("starts nothing beyond what ran at its snapshot until the row is committed", {
    timeout: 60_000,
  }, async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 20_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    const b = run(on, 0, "analyst", on.native("select 'b' as n"));
    await waitFor(() => on.source.running === 2);
    // The rebalance giving the idle place back has taken its snapshot (one statement running)
    // and is about to write its row: held there, as by a slow round trip.
    const held = on.servers[0]?.stage.hold(writesShares);
    gates.open("select 'a' as n");
    await a;
    await held?.reached;
    expect(on.source.running).toBe(1);
    // A run arriving meanwhile waits for the commit, not for a place the row gives back.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await sleep(300);
    expect(on.source.running).toBe(1);
    held?.release();
    // The commit gave the place back; server 1 may take it, and 'c' waits its turn.
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await waitFor(() => on.source.running === 2);
    const rows = await shares(on);
    const runningThen = on.source.running;
    gates.openAll();
    const answers = await Promise.all([b, c, d]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(runningThen).toBe(LIMIT);
    expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
    expect(rows.reduce((sum, row) => sum + row.held, 0)).toBeGreaterThanOrEqual(runningThen);
  });
});

describe("the source's lock", () => {
  it("keeps two servers' rebalances from both taking the last place", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 20_000 },
    });
    const on = cluster;
    const gates = gated(on);
    // Server 0's rebalance has read that nobody holds the place, and is about to write
    // that it takes it.
    const held = on.servers[0]?.stage.hold(writesShares);
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await held?.reached;
    // Server 1 wants the place meanwhile: its rebalance waits for the lock.
    const b = run(on, 1, "analyst", on.native("select 'b' as n"));
    await sleep(300);
    expect(on.source.running).toBe(0);
    held?.release();
    await waitFor(() => on.source.running === 1);
    await sleep(300);
    const runningThen = on.source.running;
    gates.openAll();
    const answers = await Promise.all([a, b]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(runningThen).toBe(1);
    expect(on.source.peak).toBe(1);
  });

  it("is waited for a limited time; the server tries again, and its heartbeat goes on", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 2,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 100, leaseMs: 1_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 20_000 },
    });
    const on = cluster;
    // A session stuck inside a rebalance holds the source's lock.
    const release = await on.holdSourceLock();
    const started = Date.now();
    const waiting = run(on, 0, "analyst", on.native("select 'waits for its place' as n"));
    await sleep(SHARES_LOCK_TIMEOUT_MS + 1_000);
    // Both servers are current although a rebalance cannot get the lock.
    const current = await on.db
      .select({ id: servers.id })
      .from(servers)
      .where(sql`${servers.expiresAt} > now()`);
    expect(current).toHaveLength(2);
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
    expect(on.source.running).toBe(0);
    const gaveUp = on.servers[0]?.logs.lines.filter((line) =>
      String(line.msg).startsWith("Dividing a data source's places among servers waited too long"),
    );
    expect(gaveUp?.length).toBeGreaterThanOrEqual(1);
    release();
    const answer = await waiting;
    expect(answer.error).toBeNull();
    console.info(
      `A source's lock held by a stuck session: the run waited ${Date.now() - started} ms in all; the rebalance gave up after ${SHARES_LOCK_TIMEOUT_MS} ms ${gaveUp?.length} time(s) and tried again, while both servers stayed current.`,
    );
  });
});

describe("a server's heartbeat", () => {
  it("goes on while a rebalance waits", { timeout: 60_000 }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      timing: { heartbeatMs: 100, leaseMs: 1_000, pollMs: 50, fastPollMs: 50 },
    });
    const on = cluster;
    expect((await run(on, 0, "analyst", on.native("select 1 as n"))).error).toBeNull();
    const live = async () =>
      Number(
        rowsOf(
          await on.db.execute(sql`select count(*)::int as n from servers where expires_at > now()`),
        )[0]?.n,
      );
    // Server 0's next rebalance waits, as for a lock.
    const stuck = on.servers[0]?.stage.hold(rebalanceBegins);
    const first = run(on, 0, "analyst", on.native("select 2 as n"));
    await stuck?.reached;
    await sleep(2_500);
    expect(await live()).toBe(2);
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
    // A run at another source, or one that needs no new place, is not refused meanwhile.
    stuck?.release();
    expect((await first).error).toBeNull();
    expect(await live()).toBe(2);
  });

  it("makes a server current from when it was sent, not from when it was answered", {
    timeout: 30_000,
  }, async () => {
    const timing = { heartbeatMs: 100, leaseMs: 2_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({ servers: 1, statementLimit: 2, timing });
    const on = cluster;
    const membership = on.servers[0]?.novi.services.membership;
    const stage = on.servers[0]?.stage;
    const renews = (text: string) => text.startsWith('update "servers"');
    // One heartbeat answers late; the ones after it never do.
    const late = stage?.hold(renews);
    await late?.reached;
    const sent = performance.now();
    const after = stage?.hold(renews);
    await sleep(1_200);
    late?.release();
    await after?.reached;
    const answered = performance.now();
    await waitFor(() => membership?.current === false, 5_000);
    const lapsedAt = performance.now();
    after?.release();
    // Current until its fence from when the late heartbeat was sent.
    expect(lapsedAt - sent).toBeLessThan(fencedAfterMs(timing) + 300);
    expect(lapsedAt - answered).toBeLessThan(fencedAfterMs(timing) - 800);
  });

  it("counts a server not current when its monotonic clock stood still and the wall clock did not", {
    timeout: 30_000,
  }, async () => {
    const timing = { heartbeatMs: 100, leaseMs: 2_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({ servers: 1, statementLimit: 2, timing });
    const on = cluster;
    const membership = on.servers[0]?.novi.services.membership;
    // No heartbeat answers from here on, as while the process is suspended.
    const held = on.servers[0]?.stage.hold((text) => text.startsWith('update "servers"'));
    await held?.reached;
    expect(membership?.current).toBe(true);
    const monotonic = performance.now();
    const wall = Date.now();
    vi.spyOn(performance, "now").mockReturnValue(monotonic);
    vi.spyOn(Date, "now").mockReturnValue(wall + 30_000);
    expect(membership?.current).toBe(false);
    vi.restoreAllMocks();
    held?.release();
  });

  it("counts a server not current once the database's clock says its row lapsed", {
    timeout: 30_000,
  }, async () => {
    // A lease long enough that the server's own clocks keep it current throughout.
    const timing = { heartbeatMs: 100, leaseMs: 30_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({
      servers: 1,
      statementLimit: 2,
      delayMs: 10,
      timing,
      runLimits: { perUser: 50, queueWaitMs: 10_000 },
    });
    const on = cluster;
    const membership = on.servers[0]?.novi.services.membership;
    const id = membership?.id as string;
    // Its heartbeats stop answering, and the database's clock moves its row past its lease
    // while the server's own clocks say it is current.
    const held = on.servers[0]?.stage.hold((text) => text.startsWith('update "servers"'));
    await held?.reached;
    await on.db
      .update(servers)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(servers.id, id));
    expect(membership?.current).toBe(true);
    const asked = performance.now();
    const waiting = run(on, 0, "analyst", on.native("select 'after the lapse' as n"));
    await waitFor(() => membership?.current === false, 2_000);
    // Long before its own clocks would have said so.
    expect(performance.now() - asked).toBeLessThan(fencedAfterMs(timing) / 2);
    await sleep(200);
    expect(on.source.running).toBe(0);
    const written = await on.db.select().from(sourceShares).where(eq(sourceShares.serverId, id));
    expect(written).toEqual([]);
    // Its heartbeat answers again: it rejoins, and the run gets its place.
    held?.release();
    expect((await waiting).error).toBeNull();
  });

  it("gives up what its server held before it counts as current again", {
    timeout: 30_000,
  }, async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      timing: { heartbeatMs: 100, leaseMs: 2_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 10_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const id = on.servers[0]?.novi.services.membership?.id as string;
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    const b = run(on, 0, "analyst", on.native("select 'b' as n"));
    await waitFor(() => on.source.running === 2);
    // Its row lapses, and with it the rows of what it holds; the next heartbeat writes it
    // again. What follows that heartbeat is held, as by a round trip.
    await on.db
      .update(servers)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(servers.id, id));
    await on.db.delete(servers).where(eq(servers.id, id));
    const following = on.servers[0]?.stage.hold((text) =>
      text.startsWith('delete from "servers" where "servers"."expires_at" < now()'),
    );
    await following?.reached;
    expect(on.servers[0]?.novi.services.membership?.current).toBe(true);
    gates.open("select 'a' as n");
    await a;
    // Server 0 is current again and runs one statement; its rows are gone. A run of its
    // own must not start on the place it held before, which server 1 may now take.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await sleep(400);
    const runningThen = on.source.running;
    following?.release();
    await sleep(200);
    gates.openAll();
    const answers = await Promise.all([b, c, d]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(runningThen).toBeLessThanOrEqual(LIMIT);
    expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
  });
});

/** Waits until `check` holds or `ms` pass; says which. */
async function within(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await sleep(5);
  }
  return false;
}

/** What `server`'s rows say it wants of the questions' places. */
async function wantedBy(on: Cluster, server: number): Promise<number> {
  const id = on.servers[server]?.novi.services.membership?.id;
  return (await shares(on)).find((row) => row.server === id)?.wanted ?? 0;
}

/**
 * A server lets go of a source when its runs there end, and divides it
 * again for the next run that arrives. Its rounds for one source follow
 * each other: a round on its way when the last run ends, and the round
 * after it, must not leave the next run's want unwritten or overwrite it.
 */
describe("a server letting go of a source as its next run arrives", () => {
  const timing = { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 };

  it("divides the source for that run, so neither server waits out its time", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      signals: "bus",
      timing,
      runLimits: { perUser: 50, queueWaitMs: 5_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const stage = on.servers[0]?.stage as Stage;
    // Server 0 holds the place; server 1 wants it.
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await waitFor(() => on.source.running === 1);
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await waitFor(async () => (await wantedBy(on, 1)) === 1);
    await sleep(200);
    // 'a' ends: server 0 gives the place back, with another round due after it. That round
    // is held, as by a slow round trip.
    const giving = stage.hold(rebalanceBegins);
    gates.open("select 'a' as n");
    await a;
    await giving.reached;
    const after = stage.hold(rebalanceBegins);
    giving.release();
    await after.reached;
    await waitFor(() => on.source.running === 1);
    // Server 1 runs 'd'. A run arrives on server 0, whose next round is still held.
    const asked = Date.now();
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await within(async () => (await wantedBy(on, 0)) === 1, 1_000);
    after.release();
    await sleep(300);
    gates.openAll();
    const answers = await Promise.all([d, c]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(Date.now() - asked).toBeLessThan(3_000);
    expect(on.source.peak).toBe(1);
  });

  it("never runs that run beside another server's statement", { timeout: 30_000 }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      signals: "bus",
      // Heartbeats, each of which asks for a round, while one is held.
      timing: { heartbeatMs: 100, leaseMs: 2_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 10_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const stage = on.servers[0]?.stage as Stage;
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await waitFor(() => on.source.running === 1);
    // 'a' ends: the round giving its place back is held while a heartbeat asks for another.
    const giving = stage.hold(rebalanceBegins);
    gates.open("select 'a' as n");
    await a;
    await giving.reached;
    await sleep(300);
    const after = stage.hold(rebalanceBegins);
    giving.release();
    await after.reached;
    // A run arrives on server 0 while the round after the return is held.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await within(() => on.source.running === 1, 1_000);
    after.release();
    await sleep(300);
    // Server 1 asks for the place meanwhile.
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await sleep(500);
    const runningThen = on.source.running;
    gates.openAll();
    const answers = await Promise.all([c, d]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(runningThen).toBe(1);
    expect(on.source.peak).toBe(1);
  });

  it("takes back the want of a run that left while its round was on its way", {
    timeout: 30_000,
  }, async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      signals: "bus",
      // So the run leaves while the round's transaction is open.
      transactions: "interleaved",
      timing,
      runLimits: { perUser: 50, queueWaitMs: 5_000 },
    });
    const on = cluster;
    const gates = gated(on);
    // Server 1 holds the place.
    const b = run(on, 1, "analyst", on.native("select 'b' as n"));
    await waitFor(() => on.source.running === 1);
    // Server 0's round for a run that waits is held as it writes its row, and the run
    // leaves meanwhile: the row it writes wants a place nobody there will use.
    const writing = on.servers[0]?.stage.hold(writesShares);
    const reader = await open(on, 0, "analyst", on.native("select 'c' as n"));
    await writing?.reached;
    await reader.cancel();
    await sleep(100);
    writing?.release();
    // Server 1 has its next run waiting when its first ends.
    const b2 = run(on, 1, "analyst", on.native("select 'b2' as n"));
    await sleep(300);
    gates.openAll();
    const answers = await Promise.all([b, b2]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(await wantedBy(on, 0)).toBe(0);
    expect(on.source.peak).toBe(1);
  });
});

const ON = [
  { kind: "pglite" as const, title: "on PGlite", skip: false },
  {
    kind: "postgres" as const,
    title:
      POSTGRES_URL === null
        ? "on a PostgreSQL server (skipped: set NOVI_TEST_POSTGRES_URL to run)"
        : "on a PostgreSQL server",
    skip: POSTGRES_URL === null,
  },
];

for (const { kind, title, skip } of ON) {
  /** A cluster on this block's database. */
  const start = (options: ClusterOptions) => startCluster({ ...options, database: kind });

  describe.skipIf(skip)(`the limit under light, bursty load, ${title}`, () => {
    it.each([
      { signals: "none" as const, latencyMs: 0 },
      { signals: "bus" as const, latencyMs: 0 },
      { signals: "none" as const, latencyMs: 5 },
      { signals: "bus" as const, latencyMs: 5 },
    ])(
      "keeps the limit at every sample under light, bursty load ($signals, a rebalance's transaction $latencyMs ms late)",
      { timeout: 60_000 },
      async ({ signals, latencyMs }) => {
        const LIMIT = 3;
        cluster = await start({
          servers: 3,
          statementLimit: LIMIT,
          delayMs: 40,
          signals,
          runLimits: { perUser: 50, userQueueLength: 200, queueLength: 200, queueWaitMs: 30_000 },
        });
        const on = cluster;
        if (latencyMs > 0) {
          for (const server of on.servers) {
            const db = server.database.db as unknown as { transaction: (...a: never[]) => unknown };
            const original = db.transaction;
            db.transaction = async (...args: never[]) => {
              if ((new Error().stack ?? "").includes("pipeline/shares.ts")) await sleep(latencyMs);
              return (original as (...a: never[]) => unknown).apply(db, args);
            };
          }
        }
        let over = 0;
        let samples = 0;
        const sampler = setInterval(() => {
          samples++;
          if (on.source.running > LIMIT) over++;
        }, 1);
        let next = 0;
        const until = Date.now() + 8_000;
        const worker = async (server: number) => {
          while (Date.now() < until) {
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
        await Promise.all([worker(0), worker(1), worker(2), worker(0), worker(1), worker(2)]);
        clearInterval(sampler);
        console.info(
          `Bursty load, ${signals}, rebalance ${latencyMs} ms late: ${on.source.received.length} statements; at most ${on.source.peak} at once (limit ${LIMIT}); over the limit in ${over} of ${samples} samples.`,
        );
        expect(over).toBe(0);
        expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
      },
    );
  });

  /**
   * Places moving at the timings Novi ships with: three servers, each
   * with people asking one 20 ms question after another. The bound held to,
   * stated in the architecture: no run refused, and no run waiting more than
   * one heartbeat (2 seconds) and a margin for a busy test machine.
   */
  describe.skipIf(skip)(`places moving between servers at the shipped timings, ${title}`, () => {
    const SECONDS = 6;
    it.each([
      { limit: 1, people: 1 },
      { limit: 1, people: 3 },
      { limit: 2, people: 1 },
      { limit: 2, people: 3 },
    ])(
      "limit $limit, three servers, $people asking on each",
      { timeout: 60_000 },
      async ({ limit, people }) => {
        cluster = await start({
          servers: 3,
          statementLimit: limit,
          delayMs: 20,
          signals: "bus",
          timing: DEFAULT_CLUSTER_TIMING,
          runLimits: { perUser: 50 },
        });
        const on = cluster;
        const until = Date.now() + SECONDS * 1_000;
        const waits: number[] = [];
        const answers: Answer[] = [];
        let next = 0;
        const worker = async (server: number) => {
          while (Date.now() < until) {
            const started = Date.now();
            const answer = await run(on, server, "analyst", on.native(`select ${next++} as n`));
            answers.push(answer);
            waits.push(Date.now() - started);
          }
        };
        await Promise.all(Array.from({ length: 3 * people }, (_, index) => worker(index % 3)));
        waits.sort((x, y) => x - y);
        const refused = answers.filter((answer) => answer.error !== null);
        const capacity = (SECONDS * 1_000 * limit) / 20;
        const line = `Limit ${limit}, three servers, ${people} asking on each, shipped timings: ${on.source.completed} statements in ${SECONDS} s (the source could run ${capacity}); a run took a median of ${waits[Math.floor(waits.length / 2)]} ms, at most ${waits.at(-1)} ms; ${refused.length} refused.`;
        console.info(line);
        expect(refused).toEqual([]);
        expect(on.source.peak).toBeLessThanOrEqual(limit);
        expect(waits.at(-1)).toBeLessThan(DEFAULT_CLUSTER_TIMING.heartbeatMs + 1_000);
        expect(on.source.completed).toBeGreaterThan(capacity / 3);
      },
    );
  });
}
