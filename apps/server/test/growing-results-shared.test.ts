import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { executionWaiters, sharedExecutions } from "../src/db/schema.ts";
import { CLUSTER_DATABASE, type Cluster, startCluster } from "./support/cluster.ts";
import { answerLarge, run, whole } from "./support/cluster-runs.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * A result that waits to grow while several servers' runs wait on its
 * statement (`growing-results.test.ts` holds what one server does): it is
 * joined, taken over with what its first run learned, and no clock runs
 * for those waiting meanwhile. Against the counting source
 * (`support/counting-driver.ts`).
 */

const MB = 1024 * 1024;
const BUSY = /The server is busy holding other large results/;

let cluster: Cluster | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
});

describe("a shared execution whose result waits to grow", () => {
  it("is joined by another person, and both are answered once there is room", async () => {
    cluster = await startCluster({
      servers: 1,
      database: CLUSTER_DATABASE,
      statementLimit: 16,
      delayMs: 20,
      runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 600_000 },
    });
    const on = cluster;
    const server = on.servers[0]?.novi;
    if (!server) throw new Error("No server.");
    const { memory, executions } = server.services.pipeline;
    const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
    answerLarge(on, { shared: { batches: 6, bytes: MB } });
    const started = run(on, 0, "analyst", on.native("select 'shared' as n"));
    await waitFor(() => memory.growing === 1);
    const joined = run(on, 0, "admin", on.native("select 'shared' as n"));
    await waitFor(() => executions.waiters === 2);
    others.release();
    const answers = await Promise.all([started, joined]);
    expect(answers.map(whole)).toEqual([
      [null, 6, false],
      [null, 6, false],
    ]);
    expect(on.source.received.length).toBe(1);
    expect(await nothingHeld(server, [])).toEqual(NOTHING);
  });

  it("is taken over by a run on another server when its runner is refused room", async () => {
    cluster = await startCluster({
      servers: 2,
      database: CLUSTER_DATABASE,
      statementLimit: 16,
      delayMs: 20,
      runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 3_000 },
    });
    const on = cluster;
    const [first, second] = on.servers;
    if (!first || !second) throw new Error("No servers.");
    const { memory } = first.novi.services.pipeline;
    // The first server's memory is held by other work all along; the second's is free.
    const others = await memory.reserve(null, 9 * MB, new AbortController().signal);
    answerLarge(on, { handed: { batches: 6, bytes: MB } });
    const started = run(on, 0, "analyst", on.native("select 'handed' as n"));
    await waitFor(() => memory.growing === 1);
    const remote = run(on, 1, "admin", on.native("select 'handed' as n"));
    const waiters = async () =>
      Number(
        rowsOf(await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`))[0]
          ?.n ?? 0,
      );
    await waitFor(async () => (await waiters()) === 1);
    // Growth queues the result, with the statement's own deadline still in force.
    // Publishing that change can finish after the other server joins.
    await waitFor(async () => {
      const [claim] = rowsOf(
        await on.db.execute(
          sql`select status, isfinite(deadline_at) as timed from ${sharedExecutions} where finished_at is null`,
        ),
      );
      return claim?.status === "waiting" && claim.timed === true;
    });
    const [refused, takenOver] = await Promise.all([started, remote]);
    expect(refused.error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(BUSY),
    });
    expect(whole(takenOver)).toEqual([null, 6, false]);
    // The first statement was stopped at the source; the second server ran it again.
    expect({ received: on.source.received.length, stopped: on.source.stoppedReading }).toEqual({
      received: 2,
      stopped: 1,
    });
    others.release();
    expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
    expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
  });

  it("is started with its whole limit by the server that takes it over, as its runner learned", async () => {
    cluster = await startCluster({
      servers: 2,
      database: CLUSTER_DATABASE,
      statementLimit: 16,
      delayMs: 20,
      runLimits: { maxResultBytes: 16 * MB, heldResultBytes: 16 * MB, queueWaitMs: 3_000 },
    });
    const on = cluster;
    const [first, second] = on.servers;
    if (!first || !second) throw new Error("No servers.");
    const here = first.novi.services.pipeline;
    const there = second.novi.services.pipeline;
    const busy = 16 * MB - here.limits.resultGrantBytes;
    // On both servers other work holds all but a first grant.
    const others = await here.memory.reserve(null, busy, new AbortController().signal);
    const othersThere = await there.memory.reserve(null, busy, new AbortController().signal);
    answerLarge(on, { learned: { batches: 6, bytes: MB } });
    const claims = async () =>
      rowsOf(
        await on.db.execute(
          sql`select status, reserved, server_id from ${sharedExecutions} order by status`,
        ),
      );
    const started = run(on, 0, "analyst", on.native("select 'learned' as n"));
    await waitFor(() => here.memory.growing === 1);
    const remote = run(on, 1, "admin", on.native("select 'learned' as n"));
    await waitFor(async () => {
      const [row] = rowsOf(
        await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`),
      );
      return Number(row?.n ?? 0) === 1;
    });
    // The runner's wait to grow runs out: it is refused, and its claim keeps what it learned.
    expect((await started).error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(BUSY),
    });
    // The second server claims the statement where the first left it: with its place at the
    // source, it waits for its whole limit, holding nothing, and sends its source nothing.
    // Its claim says it waits, so no run's time runs on a server waiting on it.
    await waitFor(
      async () => there.memory.waiting === 1 && (await claims())[0]?.status === "waiting",
    );
    expect(await claims()).toEqual([
      { status: "waiting", reserved: true, server_id: second.novi.services.membership?.id },
    ]);
    expect({
      received: on.source.received.length,
      stopped: on.source.stoppedReading,
      held: there.memory.held,
    }).toEqual({ received: 1, stopped: 1, held: busy });
    othersThere.release();
    expect(whole(await remote)).toEqual([null, 6, false]);
    expect(on.source.received.length).toBe(2);
    // Finished, with nobody else waiting for its result: nothing of the claim stays.
    await waitFor(async () => (await claims()).length === 0);
    others.release();
    expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
    expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
  });
});

describe("a claimed statement whose runner waits for its result's room", () => {
  /** A run's time, far more than a busy machine takes to come to its wait. */
  const LIMIT = 60_000;

  /**
   * The timers that would end a run for its time, as they are armed and cleared: the ones set
   * for its limit or a little less, which nothing else here is.
   */
  function limitsArmed(): ReadonlySet<unknown> {
    const armed = new Set<unknown>();
    const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      done: (...given: unknown[]) => void,
      ms?: number,
      ...given: unknown[]
    ) => {
      const timer = set(done, ms, ...given);
      if (ms !== undefined && ms > LIMIT / 2 && ms <= LIMIT) armed.add(timer);
      return timer;
    }) as typeof setTimeout);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
      armed.delete(timer);
      clear(timer);
    });
    return armed;
  }

  for (const wait of ["its first room", "its whole limit"] as const) {
    it(`stops the time of runs waiting on another server while it waits for ${wait}`, async () => {
      cluster = await startCluster({
        servers: 2,
        database: CLUSTER_DATABASE,
        statementLimit: 8,
        delayMs: 5,
        runLimits: {
          timeoutMs: LIMIT,
          queueWaitMs: 10 * LIMIT,
          maxResultBytes: 8 * MB,
          heldResultBytes: 16 * MB,
        },
      });
      const on = cluster;
      const [first, second] = on.servers;
      if (!first || !second) throw new Error("No servers.");
      const here = first.novi.services.pipeline;
      const again = wait === "its whole limit";
      // A result of six megabytes in a room with five left: its run is sent back once it
      // has started, and waits for its whole limit holding nothing.
      if (again) answerLarge(on, { held: { batches: 1, bytes: 6 * MB, way: "take" } });
      const others = await here.memory.reserve(
        null,
        (again ? 11 : 16) * MB,
        new AbortController().signal,
      );
      const statuses = async () =>
        rowsOf(await on.db.execute(sql`select status from ${sharedExecutions}`)).map(
          (row) => row.status,
        );
      const query = on.native("select 'held' as n");
      const armed = limitsArmed();
      const local = run(on, 0, "analyst", query);
      await waitFor(
        async () => here.memory.waiting === 1 && (await statuses()).join() === "waiting",
      );
      expect(on.source.received.length).toBe(again ? 1 : 0);
      const remote = run(on, 1, "admin", query);
      await waitFor(async () => {
        const [row] = rowsOf(
          await on.db.execute(sql`select count(*)::int as n from ${executionWaiters}`),
        );
        return Number(row?.n ?? 0) === 1;
      });
      // Neither run's time goes on, on either server.
      await waitFor(() => armed.size === 0, "the runs' time to stop");
      // Twice a run's whole time passes, by the clock deadlines are read on: each is given it back.
      const real = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => real() + 2 * LIMIT);
      // A server whose clock went on that far runs nothing until its next heartbeat.
      const members = [first, second].map(({ novi }) => novi.services.membership);
      await waitFor(() => members.every((member) => member?.current === true));
      expect(await statuses()).toEqual(["waiting"]);
      expect(here.memory.waiting).toBe(1);
      others.release();
      expect([(await local).error, (await remote).error]).toEqual([null, null]);
      expect(on.source.received.length).toBe(again ? 2 : 1);
      expect(await nothingHeld(first.novi, [])).toEqual(NOTHING);
      expect(await nothingHeld(second.novi, [])).toEqual(NOTHING);
    });
  }
});
