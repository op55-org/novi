import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { servers, sourceShares } from "../src/db/schema.ts";
import { fencedAfterMs } from "../src/jobs/servers.ts";
import { type Cluster, startCluster } from "./support/cluster.ts";
import { rebalanceBegins, run, writesShares } from "./support/cluster-runs.ts";
import { gated, renewedBy } from "./support/shared-source.ts";
import { sleep, waitFor } from "./support/waiting.ts";

/**
 * What keeps a server one of those that share a source's statement limit:
 * the source's lock, its heartbeat while a rebalance waits, and when it
 * counts as current. The tests hold statements where PostgreSQL would let
 * other servers' statements in (`support/stage.ts`).
 */

let cluster: Cluster | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

describe("the source's lock", () => {
  it("keeps two servers' rebalances from both taking the last place", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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

  it("is waited for a limited time; the server tries again, and its heartbeat goes on", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 2,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 100, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
    });
    const on = cluster;
    // A session stuck inside a rebalance holds the source's lock.
    const release = await on.holdSourceLock();
    const waiting = run(on, 0, "analyst", on.native("select 'waits for its place' as n"));
    const gaveUp = () =>
      on.servers[0]?.logs.lines.filter((line) =>
        String(line.msg).startsWith(
          "Dividing a data source's places among servers waited too long",
        ),
      );
    await waitFor(() => (gaveUp()?.length ?? 0) >= 1, "the rebalance to give up its wait");
    // Both servers' heartbeats go on although a rebalance cannot get the lock.
    await renewedBy(on, 5);
    expect(on.source.running).toBe(0);
    release();
    const answer = await waiting;
    expect(answer.error).toBeNull();
  });
});

describe("a server's heartbeat", () => {
  it("goes on while a rebalance waits", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 5,
      delayMs: 10,
      timing: { heartbeatMs: 100, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { queueWaitMs: 60_000 },
    });
    const on = cluster;
    expect((await run(on, 0, "analyst", on.native("select 1 as n"))).error).toBeNull();
    // Server 0's next rebalance waits, as for a lock.
    const stuck = on.servers[0]?.stage.hold(rebalanceBegins);
    const first = run(on, 0, "analyst", on.native("select 2 as n"));
    await stuck?.reached;
    await renewedBy(on, 10);
    stuck?.release();
    expect((await first).error).toBeNull();
    await renewedBy(on, 1);
  });

  it("makes a server current from when it was sent, not from when it was answered", async () => {
    // A lease no stall of the machine outlasts: its end is reached by the server's clock below.
    const timing = { heartbeatMs: 100, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({ servers: 1, statementLimit: 2, timing });
    const on = cluster;
    const membership = on.servers[0]?.novi.services.membership;
    const stage = on.servers[0]?.stage;
    /** Whether the server counts as current once its monotonic clock reads `ms`. */
    const currentAt = (ms: number) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(ms);
      try {
        return membership?.current;
      } finally {
        clock.mockRestore();
      }
    };
    const renews = (text: string) => text.startsWith('update "servers"');
    // One heartbeat answers late; the ones after it never do.
    const late = stage?.hold(renews);
    await late?.reached;
    const sent = performance.now();
    const after = stage?.hold(renews);
    await sleep(300);
    late?.release();
    await after?.reached;
    const answered = performance.now();
    // Current until its fence from when the late heartbeat was sent, before `sent` was read; by
    // when it was answered, it would be for some 300 ms more.
    expect(currentAt(answered)).toBe(true);
    expect(currentAt(sent + fencedAfterMs(timing))).toBe(false);
    expect(answered - sent).toBeGreaterThanOrEqual(290);
    after?.release();
  });

  it("counts a server not current when its monotonic clock stood still and the wall clock did not", async () => {
    const timing = { heartbeatMs: 100, leaseMs: 20_000, pollMs: 50, fastPollMs: 50 };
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

  it("says it did not run, when its process stood still for longer than its lease", async () => {
    const timing = { heartbeatMs: 100, leaseMs: 1_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({ servers: 1, statementLimit: 2, timing });
    const on = cluster;
    const membership = on.servers[0]?.novi.services.membership;
    await waitFor(() => membership?.current === true);
    // The process runs nothing for a second and a half, as when it is paused.
    const until = performance.now() + 1_500;
    while (performance.now() < until) {
      // Holding the thread.
    }
    await waitFor(() =>
      (on.servers[0]?.logs.lines ?? []).some((line) =>
        String(line.msg).startsWith("This server did not run for "),
      ),
    );
    // Its pool answers, so it joins again, and says so.
    await waitFor(() => membership?.current === true);
    const said = on.servers[0]?.logs.lines.map((line) => String(line.msg)) ?? [];
    // In a line of its own; or in the first one, where a statement of its pool answered as it went
    // on, so that its row had lapsed and it had nothing to give up.
    expect(said).toContainEqual(
      expect.stringMatching(
        /^This server (runs again after a pause, and joined the other|did not run for .* it joined them again)/,
      ),
    );
    expect(said.some((msg) => msg.includes("connections to the application database"))).toBe(false);
  });

  it("counts a server not current once the database's clock says its row lapsed", async () => {
    // A lease long enough that the server's own clocks keep it current throughout.
    const timing = { heartbeatMs: 100, leaseMs: 300_000, pollMs: 50, fastPollMs: 50 };
    cluster = await startCluster({
      servers: 1,
      statementLimit: 2,
      delayMs: 10,
      timing,
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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
    await waitFor(() => membership?.current === false);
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

  it("gives up what its server held before it counts as current again", async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      timing: { heartbeatMs: 100, leaseMs: 30_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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
