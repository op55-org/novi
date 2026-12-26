import { loadavg } from "node:os";
import { datasourceRoutes } from "@novi/core";
import { eq, like, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dataSources, servers, settings, sourceShares } from "../src/db/schema.ts";
import { DEFAULT_CLUSTER_TIMING, fencedAfterMs } from "../src/jobs/servers.ts";
import { SHARES_LOCK_TIMEOUT_MS } from "../src/pipeline/shares.ts";
import {
  CLUSTER_DATABASES,
  type Cluster,
  type ClusterOptions,
  ON_POSTGRES,
  POSTGRES_URL,
  startCluster,
} from "./support/cluster.ts";
import { type Answer, open, rebalanceBegins, run, writesShares } from "./support/cluster-runs.ts";
import type { Stage } from "./support/stage.ts";
import { inRounds, opening, sleep, waitFor } from "./support/waiting.ts";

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

/**
 * Waits until every server's heartbeat has renewed its row `times` over
 * from now on, as the database has it: each time both when it was seen and
 * when it lapses are later. Then every server counts itself current.
 */
async function renewedBy(on: Cluster, times: number): Promise<void> {
  const rows = async () => {
    const read = await on.db
      .select({ id: servers.id, seenAt: servers.seenAt, expiresAt: servers.expiresAt })
      .from(servers);
    return new Map(read.map((row) => [row.id, row]));
  };
  const ids = on.servers.map(({ novi }) => novi.services.membership?.id ?? "");
  let last = await rows();
  for (let time = 1; time <= times; time++) {
    last = await inRounds(
      rows,
      (now) =>
        ids.every((id) => {
          const [before, after] = [last.get(id), now.get(id)];
          return (
            before !== undefined &&
            after !== undefined &&
            after.seenAt > before.seenAt &&
            after.expiresAt > before.expiresAt
          );
        }),
      `every server's heartbeat number ${time}`,
    );
  }
  expect(on.servers.map(({ novi }) => novi.services.membership?.current)).toEqual(
    ids.map(() => true),
  );
}

describe("a returned place across two servers", () => {
  it.each(
    CLUSTER_DATABASES.flatMap((database) =>
      [false, true].map((perServer) => ({ database, perServer })),
    ),
  )(
    "uses the saved limit even for two immediate returns ($database, per server $perServer)",
    async ({ database, perServer }) => {
      cluster = await startCluster({
        database,
        servers: 2,
        statementLimit: 3,
        signals: "none",
        timing: { pollMs: 50, fastPollMs: 50 },
      });
      const on = cluster;
      const gate = on.servers[1]?.novi.services.pipeline.gate;
      if (!gate) throw new Error("Missing gate.");
      const admin = on.client(0, "admin");
      const id = on.datasourceId;
      const save = async (statementLimit: number) => {
        const params = { id };
        const { revision } = await admin.ok(datasourceRoutes.get, { params });
        await admin.ok(datasourceRoutes.update, { params, body: { revision, statementLimit } });
      };
      const signal = new AbortController().signal;
      const source = { id, limit: 3, perServer };
      const enter = (userId: string) =>
        gate.enter({ source, userId, workClass: "question" }, { signal });
      const left = await enter("left");
      const right = await enter("right");
      try {
        left.giveBack();
        right.giveBack();
        await save(1);
        const one = Promise.resolve(left.take(signal));
        const two = Promise.resolve(right.take(signal));
        await Promise.race([one, two]);
        expect([gate.running(`source:${id}`), gate.waiting(`source:${id}`)]).toEqual([1, 1]);
        await save(2);
        await Promise.all([one, two]);
        expect(gate.running(`source:${id}`)).toBe(2);
      } finally {
        left();
        right();
      }
    },
  );

  it.each(CLUSTER_DATABASES)(
    "checks a division made between a raise and a return to the original limit (%s)",
    async (database) => {
      cluster = await startCluster({ database, servers: 1, statementLimit: 1 });
      const on = cluster;
      const gate = on.servers[0]?.novi.services.pipeline.gate;
      if (!gate) throw new Error("Missing gate.");
      const id = on.datasourceId;
      const { revision } = await on.client(0, "admin").ok(datasourceRoutes.get, { params: { id } });
      const set = (statementLimit: number, revision: number) =>
        on.db.update(dataSources).set({ statementLimit, revision }).where(eq(dataSources.id, id));
      const controller = new AbortController();
      const ask = (userId: string) =>
        gate.enter(
          { source: { id, limit: 1, revision }, userId, workClass: "question" },
          { signal: controller.signal },
        );
      gate.saved(id, 1, revision);
      // Both changes are seen in one read by the gate while a division
      // under the source lock reads the higher limit between them.
      const resume = gate.pause(id);
      await set(3, revision + 1);
      const first = ask("first");
      const second = ask("second");
      try {
        await waitFor(async () => (await shares(on)).some((row) => row.held === 2));
        await set(1, revision + 2);
        gate.saved(id, 1, revision + 2);
        resume();
        const one = await first;
        expect(gate.running(`source:${id}`)).toBe(1);
        expect(gate.waiting(`source:${id}`)).toBe(1);
        one();
        (await second)();
      } finally {
        controller.abort();
        await Promise.allSettled([first, second].map((work) => work.then((release) => release())));
      }
    },
  );

  it.each(CLUSTER_DATABASES)(
    "lets running statements finish across a decrease without reusing a place on either server (%s)",
    async (database) => {
      cluster = await startCluster({ database, servers: 2, statementLimit: 2 });
      const on = cluster;
      const gates = gated(on);
      const admin = on.client(0, "admin");
      const params = { id: on.datasourceId };
      const first = run(on, 0, "analyst", on.native("select 1 as n"));
      const second = run(on, 1, "analyst", on.native("select 2 as n"));
      let third: Promise<Answer> | undefined;
      try {
        await waitFor(() => on.source.running === 2);
        const { revision } = await admin.ok(datasourceRoutes.get, { params });
        await admin.ok(datasourceRoutes.update, { params, body: { statementLimit: 1, revision } });
        expect(on.source.running).toBe(2);
        gates.open("select 1 as n");
        expect((await first).error).toBeNull();
        third = run(on, 0, "analyst", on.native("select 3 as n"));
        // Wait for server 0 to publish this request while server 1
        // still has its statement. Neither an old share nor a new
        // division gives server 0 a place at the saved limit.
        await waitFor(
          async () =>
            on.source.running === 2 ||
            (await shares(on)).some((row) => row.wanted === 1 && row.held === 0),
        );
        const here = on.servers[0]?.novi.services.pipeline.gate;
        expect(here?.waiting(`source:${on.datasourceId}`)).toBe(1);
        expect(on.source.running).toBe(1);
      } finally {
        gates.openAll();
      }
      expect((await second).error).toBeNull();
      expect((await third)?.error).toBeNull();
    },
  );

  it.each([false, true])(
    "checks a copy's limit when its server is current again (row lapsed %s)",
    async (lapsed) => {
      cluster = await startCluster({
        servers: 2,
        statementLimit: 2,
        signals: "none",
        timing: { leaseMs: 30_000 },
      });
      const on = cluster;
      const reader = on.servers[1];
      const membership = reader?.novi.services.membership;
      if (!reader || !membership) throw new Error("Missing server.");
      const gate = reader.novi.services.pipeline.gate;
      const params = { id: on.datasourceId };
      const admin = on.client(0, "admin");
      const { revision } = await admin.ok(datasourceRoutes.get, { params });
      const source = { id: on.datasourceId, limit: 2, revision, perServer: true };
      const controller = new AbortController();
      const enter = (userId: string) =>
        gate.enter({ source, userId, workClass: "question" }, { signal: controller.signal });
      const first = await enter("first");
      first.giveBack();
      const beat = reader.stage.hold((text) => text.startsWith('update "servers"'));
      await beat.reached;
      membership.lapsed();
      if (lapsed) {
        await on.db.delete(servers).where(eq(servers.id, membership.id));
        await admin.ok(datasourceRoutes.update, { params, body: { statementLimit: 1, revision } });
      }
      const left = Promise.resolve(first.take(controller.signal));
      const right = enter("second");
      const key = `source:${source.id}`;
      const back = opening();
      let rounds = 0;
      membership.onBeat(async () => {
        if (++rounds === 2) back.open();
      });
      try {
        expect(gate.waiting(key)).toBe(2);
        beat.release();
        await back.promise;
        expect([gate.running(key), gate.waiting(key)]).toEqual(lapsed ? [1, 1] : [2, 0]);
        await left;
        first();
        (await right)();
      } finally {
        beat.release();
        first();
        controller.abort();
        await Promise.allSettled([left, right.then((release) => release())]);
      }
    },
  );

  it("a server joining during a save waits too, and a lost writer cannot commit after its pause expires", async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 2, timing: { leaseMs: 30_000 } });
    const on = cluster;
    const admin = on.client(0, "admin");
    const params = { id: on.datasourceId };
    const { revision } = await admin.ok(datasourceRoutes.get, { params });
    const held = on.servers[0]?.stage.hold(
      (text, where) => text === "begin" && where.includes("pipeline/limit-changes.ts"),
    );
    if (!held) throw new Error("Missing server");
    const saving = admin.call(datasourceRoutes.update, {
      params,
      body: { statementLimit: 1, revision },
    });
    try {
      await held.reached;
      const server = on.servers[await on.add()];
      if (!server) throw new Error("Missing server");
      const gate = server.novi.services.pipeline.gate;
      const source = { id: on.datasourceId, limit: 2, revision, perServer: true };
      const enter = (userId: string) =>
        gate.enter(
          { source, userId, workClass: "question" },
          { signal: new AbortController().signal },
        );
      const first = enter("first");
      const second = enter("second");
      expect(gate.waiting(`source:${source.id}`)).toBe(2);
      // Expire the edit by the database clock, without a sleep.
      await on.db
        .update(settings)
        .set({ updatedAt: sql`now() - make_interval(secs => ${31})` })
        .where(like(settings.key, "source-limit-change/%"));
      await on.servers[1]?.signals.publish("novi_limits", source.id);
      for (const release of await Promise.all([first, second])) release();
    } finally {
      held.release();
    }
    expect((await saving).status).toBe(503);
    expect((await admin.ok(datasourceRoutes.get, { params })).statementLimit).toBe(2);
  });

  it.each(CLUSTER_DATABASES)(
    "takes the first release ahead of later arrivals, even on the busier server (%s)",
    async (database) => {
      cluster = await startCluster({
        database,
        servers: 2,
        statementLimit: 3,
        timing: { pollMs: 50, fastPollMs: 50 },
        runLimits: { queueWaitMs: 30_000 },
      });
      const on = cluster;
      const controller = new AbortController();
      const { signal } = controller;
      const releases = new Set<() => void>();
      try {
        for (const older of [0, 1]) {
          const later = 1 - older;
          const source = { id: on.datasourceId, limit: 3 };
          const enter = async (index: number, userId: string) => {
            const gate = on.servers[index]?.novi.services.pipeline.gate;
            if (!gate) throw new Error("Missing gate");
            const place = await gate.enter({ source, userId, workClass: "question" }, { signal });
            releases.add(place);
            return place;
          };
          const left = await enter(older, "left");
          const right = await enter(older, "right");
          const first = await enter(older, "first");
          first.giveBack();
          const borrowed = await enter(later, "borrowed");
          const behind = enter(later, "later");
          await waitFor(async () => (await wantedBy(on, later)) === 2);
          const retake = Promise.resolve(first.take(signal));
          await waitFor(async () => (await wantedBy(on, older)) === 3);
          borrowed();
          const winner = await Promise.race([
            behind.then(() => "later"),
            retake.then(() => "first"),
          ]);
          expect(winner).toBe("first");
          first();
          (await behind)();
          left();
          right();
          await waitFor(async () => (await shares(on)).length === 0);
        }
      } finally {
        controller.abort();
        for (const release of releases) release();
      }
    },
  );
});

describe("a server giving back a place", () => {
  it("starts nothing on it while the return is on its way", async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      // Long heartbeats, so only the rebalances this test causes happen.
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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

  it("starts nothing beyond what ran at its snapshot until the row is committed", async () => {
    const LIMIT = 2;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      transactions: "interleaved",
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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

describe("a statement ending where another server waits", () => {
  it("starts nothing on its place until the source is divided again", async () => {
    const LIMIT = 3;
    cluster = await startCluster({
      servers: 2,
      statementLimit: LIMIT,
      delayMs: 10,
      signals: "bus",
      // Long heartbeats, so only the rounds this test causes happen.
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 30_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const stage = on.servers[0]?.stage as Stage;
    const gate = on.servers[0]?.novi.services.pipeline.gate;
    const key = `source:${on.datasourceId}`;
    // Server 1 runs 'd1'; server 0 runs 'a' and 'b', and 'c' waits there, before server 1's
    // 'd2': the division gives server 0 two places, the third being owed to 'c', the older.
    const d1 = run(on, 1, "analyst", on.native("select 'd1' as n"));
    await waitFor(() => on.source.running === 1);
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    const b = run(on, 0, "analyst", on.native("select 'b' as n"));
    await waitFor(() => on.source.running === 3);
    const c = await open(on, 0, "analyst", on.native("select 'c' as n"));
    await waitFor(async () => (await wantedBy(on, 0)) === 3);
    const d2 = run(on, 1, "analyst", on.native("select 'd2' as n"));
    await waitFor(async () => (await wantedBy(on, 1)) === 2);
    // A round of server 0 that read both rows: it begins after server 1's was committed.
    const reading = stage.hold(writesShares);
    await on.servers[1]?.signals.publish("novi_shares", on.datasourceId);
    await reading.reached;
    // Its next rounds are held as they begin: what it holds stays as that round divided it.
    const next = stage.hold(
      (text, where) => rebalanceBegins(text, where) && !where.includes("#beat"),
    );
    reading.release();
    // 'c' leaves, and 'c2' asks after 'd2': by the division the third place is now 'd2''s.
    await c.cancel();
    await next.reached;
    const c2 = run(on, 0, "analyst", on.native("select 'c2' as n"));
    await waitFor(() => gate?.waiting(key) === 1);
    // 'a' ends. Server 0 is not over its part as last divided, but server 1 waits: the place
    // is not started on until the source is divided again.
    gates.open("select 'a' as n");
    await waitFor(() => gate?.waiting(key) === 0 || gate?.running(key) === 1);
    expect(gate?.waiting(key)).toBe(1);
    expect(on.source.running).toBe(2);
    // Divided again, the place goes to the run waiting longest.
    next.release();
    await waitFor(() => on.source.received.some((statement) => statement.text.includes("'d2'")));
    expect(on.source.received.some((statement) => statement.text.includes("'c2'"))).toBe(false);
    gates.openAll();
    const answers = await Promise.all([a, b, c2, d1, d2]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
  });
});

describe("a place no server holds, owed to two servers", () => {
  it("goes to the one the division serves first, rather than sitting idle for both", async () => {
    const LIMIT = 5;
    cluster = await startCluster({
      servers: 3,
      statementLimit: LIMIT,
      delayMs: 10,
      signals: "bus",
      // Long heartbeats, so only the rounds this test causes happen.
      timing: { heartbeatMs: 5_000, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
      runLimits: { perUser: 50, queueWaitMs: 30_000 },
    });
    const on = cluster;
    const gates = gated(on);
    const statement = (text: string) => on.native(`select '${text}' as n`);
    const started = (text: string) =>
      on.source.received.some((each) => each.text.includes(`'${text}'`));
    // Server 0 runs three statements, servers 1 and 2 one each: the limit is taken.
    const x = ["x1", "x2", "x3"].map((text) => run(on, 0, "analyst", statement(text)));
    await waitFor(() => on.source.running === 3);
    const y1 = run(on, 1, "analyst", statement("y1"));
    await waitFor(() => on.source.running === 4);
    const z1 = run(on, 2, "analyst", statement("z1"));
    await waitFor(() => on.source.running === 5);
    // Each of servers 1 and 2 asks for one more, server 1 first: the division gives server 0
    // one place, and two to each of the others.
    const y2 = run(on, 1, "analyst", statement("y2"));
    await waitFor(async () => (await wantedBy(on, 1)) === 2);
    const z2 = run(on, 2, "analyst", statement("z2"));
    await waitFor(async () => (await wantedBy(on, 2)) === 2);
    // One of server 0's statements ends: it gives that place back, and nobody holds it.
    gates.open("select 'x3' as n");
    await x[2];
    // The place goes to 'y2', which has waited longest, while 'z2' waits for server 0's next.
    await waitFor(() => started("y2"));
    expect(started("z2")).toBe(false);
    expect(on.source.running).toBe(LIMIT);
    gates.openAll();
    for (const answer of await Promise.all([...x, y1, y2, z1, z2])) expect(answer.error).toBeNull();
    expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
  });
});

describe("the signals servers send each other of a source's places", () => {
  it.each(CLUSTER_DATABASES)(
    "end once nothing changes, however often each looks again (%s)",
    async (database) => {
      cluster = await startCluster({
        database,
        servers: 2,
        statementLimit: 2,
        delayMs: 10,
        signals: "bus",
        timing: { heartbeatMs: 100, leaseMs: 60_000, pollMs: 50, fastPollMs: 50 },
        runLimits: { perUser: 50, queueWaitMs: 60_000 },
      });
      const on = cluster;
      const sent = on.servers.map(({ signals }) => vi.spyOn(signals, "publish"));
      const signals = () =>
        sent.flatMap(({ mock }) => mock.calls).filter(([channel]) => channel === "novi_shares")
          .length;
      /** How many are sent while each server's heartbeat divides the source anew five times. */
      const atRest = async () => {
        // What the last change caused is over within a heartbeat or two.
        await renewedBy(on, 2);
        const before = signals();
        await renewedBy(on, 5);
        return signals() - before;
      };
      const gates = gated(on);
      // Each server runs a statement on one of the two places, and a third run waits.
      const first = run(on, 0, "analyst", on.native("select 'first' as n"));
      await waitFor(() => on.source.running === 1);
      const second = run(on, 1, "analyst", on.native("select 'second' as n"));
      await waitFor(() => on.source.running === 2);
      const third = run(on, 1, "analyst", on.native("select 'third' as n"));
      await waitFor(async () => (await wantedBy(on, 1)) === 2);
      expect((await shares(on)).map((row) => row.held)).toEqual([1, 1]);
      // It was said that a run waits; that it still does is not said again.
      expect(signals()).toBeGreaterThan(0);
      expect(await atRest()).toBe(0);
      // Nor is it once every place was given back.
      gates.openAll();
      for (const answer of await Promise.all([first, second, third])) {
        expect(answer.error).toBeNull();
      }
      await waitFor(async () => (await shares(on)).length === 0);
      expect(await atRest()).toBe(0);
    },
  );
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
    const started = Date.now();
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
    console.info(
      `A source's lock held by a stuck session: the run waited ${Date.now() - started} ms in all; the rebalance gave up after ${SHARES_LOCK_TIMEOUT_MS} ms ${gaveUp()?.length} time(s) and tried again, while both servers stayed current.`,
    );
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
    expect(said).toContain(
      "This server runs again after a pause, and joined the other servers again.",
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
  const staged = {
    servers: 2,
    statementLimit: 1,
    delayMs: 10,
    signals: "bus" as const,
    timing,
    // Long enough that a run refused as busy was starved, not slow.
    runLimits: { perUser: 50, queueWaitMs: 60_000 },
  };

  /**
   * Server 0's statement 'a' ends: the round giving its place back is held
   * after its snapshot, as it writes, while a signal from server 1 asks for
   * another round after it; that round is held as it begins. Returns it.
   */
  async function giveBack(on: Cluster, gates: ReturnType<typeof gated>, a: Promise<Answer>) {
    const stage = on.servers[0]?.stage as Stage;
    const begins = stage.hold(
      (text, where) => rebalanceBegins(text, where) && !where.includes("#beat"),
    );
    gates.open("select 'a' as n");
    await a;
    await begins.reached;
    const writing = stage.hold(writesShares);
    begins.release();
    await writing.reached;
    await on.servers[1]?.signals.publish("novi_shares", on.datasourceId);
    await sleep(50);
    const after = stage.hold(rebalanceBegins);
    writing.release();
    await after.reached;
    return after;
  }

  it("divides the source for that run, so neither server waits out its time", async () => {
    cluster = await startCluster(staged);
    const on = cluster;
    const gates = gated(on);
    // Server 0 holds the place; server 1 wants it.
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await waitFor(() => on.source.running === 1);
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await waitFor(async () => (await wantedBy(on, 1)) === 1);
    await sleep(200);
    const after = await giveBack(on, gates, a);
    await waitFor(() => on.source.running === 1);
    // Server 1 runs 'd'. A run arrives on server 0, whose next round is still held: given
    // a moment for any other round of server 0 to write that it wants a place.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await within(async () => (await wantedBy(on, 0)) === 1, 2_000);
    after.release();
    await sleep(300);
    gates.openAll();
    const answers = await Promise.all([d, c]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(on.source.peak).toBe(1);
  });

  it("never runs that run beside another server's statement", async () => {
    cluster = await startCluster(staged);
    const on = cluster;
    const gates = gated(on);
    const a = run(on, 0, "analyst", on.native("select 'a' as n"));
    await waitFor(() => on.source.running === 1);
    const after = await giveBack(on, gates, a);
    // A run arrives on server 0 while the round after the return is held: given a moment
    // for any other round of server 0 to give it the place.
    const c = run(on, 0, "analyst", on.native("select 'c' as n"));
    await within(() => on.source.running === 1, 2_000);
    after.release();
    await sleep(300);
    // Server 1 asks for the place meanwhile.
    const d = run(on, 1, "analyst", on.native("select 'd' as n"));
    await sleep(500);
    const runningThen = on.source.running;
    gates.openAll();
    const answers = await Promise.all([c, d]);
    for (const answer of answers) expect(answer.error).toBeNull();
    expect(runningThen).toBeLessThanOrEqual(1);
    expect(on.source.peak).toBe(1);
  });

  it("takes back the want of a run that left while its round was on its way", async () => {
    cluster = await startCluster({
      servers: 2,
      statementLimit: 1,
      delayMs: 10,
      signals: "bus",
      // So the run leaves while the round's transaction is open.
      transactions: "interleaved",
      timing,
      runLimits: { perUser: 50, queueWaitMs: 60_000 },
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
    title: ON_POSTGRES,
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
      "keeps the limit at every sample under light, bursty load ($signals, a rebalance committing $latencyMs ms late)",
      async ({ signals, latencyMs }) => {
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
        if (latencyMs > 0) {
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
                late++;
                await sleep(latencyMs);
                return result;
              };
              return original.call(db, delayed, ...rest);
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
          `Bursty load, ${signals}, rebalance committing ${latencyMs} ms late (${late} rebalances): ${on.source.received.length} statements; at most ${on.source.peak} at once (limit ${LIMIT}); over the limit in ${over} of ${samples} samples.`,
        );
        if (latencyMs > 0) expect(late).toBeGreaterThan(0);
        expect(over).toBe(0);
        expect(on.source.peak).toBeLessThanOrEqual(LIMIT);
      },
    );
  });

  /**
   * Places moving at the timings Novi ships with: three servers, each with
   * people asking one 20 ms question after another, twenty each. What is
   * held does not depend on how fast the machine is:
   *
   * - every run is answered, none refused as busy;
   * - the source never runs more than its limit;
   * - places keep moving: while a run waits at the gate for a place, the
   *   other servers start at most twice as many statements as their places
   *   for each run of its server's ahead of it and itself (`rounds`: the
   *   division serves the longest-waiting server first), and its own
   *   server's heartbeat comes at most `BEATS` times (a run waits about a heartbeat at most, the bound
   *   stated in the architecture, with room for a busy machine);
   * - runs are answered at no less than `SHARE` of the rate of the same
   *   people asking on one server alone, measured in the same test: places
   *   that sat idle while runs waited would fall far below it.
   */
  describe.skipIf(skip)(`places moving between servers at the shipped timings, ${title}`, () => {
    const RUNS = 20;
    const BEATS = 3;
    const SHARE = 0.2;
    /** The most statements other servers may start while one run waits. */
    const rounds = (limit: number, people: number) => 2 * 2 * limit * people;

    /** Statements a second for `askers` asking `RUNS` questions each, one after another, on `on`. */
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
      const began = performance.now();
      await Promise.all(
        askers.map(async (server) => {
          for (let count = 0; count < RUNS; count++) {
            const text = `select ${next++} as n`;
            serverOf.set(text, server);
            answers.push(await run(on, server, "analyst", on.native(text)));
          }
        }),
      );
      const seconds = (performance.now() - began) / 1_000;
      return { answers, waited, perSecond: answers.length / seconds };
    }

    it.each([
      { limit: 1, people: 1 },
      { limit: 1, people: 3 },
      { limit: 2, people: 1 },
      { limit: 2, people: 3 },
    ])("limit $limit, three servers, $people asking on each", async ({ limit, people }) => {
      const options = {
        statementLimit: limit,
        delayMs: 20,
        signals: "bus" as const,
        timing: DEFAULT_CLUSTER_TIMING,
        runLimits: { perUser: 50 },
      };
      const askers = Array.from({ length: 3 * people }, (_, index) => index % 3);
      // The same people on one server alone, for comparison.
      cluster = await start({ ...options, servers: 1 });
      const alone = await ask(
        cluster,
        askers.map(() => 0),
      );
      await cluster.stop();
      cluster = await start({ ...options, servers: 3 });
      const on = cluster;
      const shared = await ask(on, askers);
      const most = (key: "rounds" | "beats") =>
        Math.max(0, ...shared.waited.map((each) => each[key]));
      console.info(
        `Limit ${limit}, three servers, ${people} asking on each, shipped timings: ${shared.answers.length} runs at ${shared.perSecond.toFixed(1)} a second, against ${alone.perSecond.toFixed(1)} on one server alone (${Math.round((100 * shared.perSecond) / alone.perSecond)}%); while a run waited, the other servers started at most ${most("rounds")} statements and its server's heartbeat came at most ${most("beats")} times; load average ${loadavg()[0]?.toFixed(1)}.`,
      );
      for (const { answers } of [alone, shared]) {
        expect(answers.filter((answer) => answer.error !== null)).toEqual([]);
      }
      expect(shared.waited).toHaveLength(askers.length * RUNS);
      expect(on.source.peak).toBeLessThanOrEqual(limit);
      expect(most("rounds")).toBeLessThanOrEqual(rounds(limit, people));
      expect(most("beats")).toBeLessThanOrEqual(BEATS);
      expect(shared.perSecond).toBeGreaterThan(SHARE * alone.perSecond);
    });
  });
}
