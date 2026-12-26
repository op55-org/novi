import { NoviError } from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Readiness } from "../src/db/database.ts";
import { jobs } from "../src/db/schema.ts";
import { createJobQueue, type JobHandler, WouldRepeat } from "../src/jobs/queue.ts";
import type { Clock } from "../src/platform/clock.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";
import { createTestServer, type TestServer } from "./support/server.ts";
import { inRounds, settled, waitFor } from "./support/waiting.ts";

/**
 * Job leases: two queues over one database stand for two servers. A claim
 * counts an attempt and holds a lease the run renews, written and judged on
 * the database's clock; a run whose lease ran out writes nothing when it
 * ends; each handler has a deadline.
 */

let server: TestServer;
const releases: (() => void)[] = [];
/** Runs a test leaves going, finished before the database closes. */
const leftRunning: Promise<unknown>[] = [];

beforeAll(async () => {
  server = await createTestServer();
});
afterAll(async () => {
  for (const release of releases) release();
  await Promise.allSettled(leftRunning);
  await server.stop();
});
// Each test's jobs alone: one left queued by another test could fall due as the clock moves.
beforeEach(async () => {
  await server.services.db.delete(jobs);
});

/** A lease that runs out within a test, on the database's clock. */
const SHORT_LEASE_MS = 300;
/** A lease that does not run out during a test. */
const LONG_LEASE_MS = 60_000;

function queue(
  options: {
    leaseMs?: number;
    renewMs?: number;
    stopGraceMs?: number;
    clock?: Clock;
    db?: Database;
    ready?: () => Promise<Readiness>;
  } = {},
) {
  const logger = memoryLogger();
  const made = createJobQueue({
    db: options.db ?? server.services.db,
    clock: options.clock ?? server.clock,
    logger,
    ...(options.ready ? { ready: options.ready } : {}),
    leaseMs: options.leaseMs ?? LONG_LEASE_MS,
    // Renewal runs on real time; by default it does not come round during a test.
    renewMs: options.renewMs ?? 60_000,
    stopGraceMs: options.stopGraceMs ?? 1_000,
  });
  return Object.assign(made, { logger });
}

/** A handler that says when it starts and finishes when told. */
function blocking(): { handler: JobHandler; started: Promise<AbortSignal>; release: () => void } {
  let release!: () => void;
  let started!: (signal: AbortSignal) => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  const startedPromise = new Promise<AbortSignal>((resolve) => {
    started = resolve;
  });
  return {
    handler: async (_payload, run) => {
      started(run.signal);
      await released;
    },
    started: startedPromise,
    release,
  };
}

async function row(id: string | null) {
  if (id === null) throw new Error("No job was queued.");
  const [found] = await server.services.db.select().from(jobs).where(eq(jobs.id, id));
  return found;
}

/** How far a job's lease reaches past the database's clock now, in milliseconds. */
async function leaseLeft(id: string | null): Promise<number> {
  const [found] = await server.services.db
    .select({
      left: sql<number>`(extract(epoch from (${jobs.leaseExpiresAt} - now())) * 1000)::float8`,
    })
    .from(jobs)
    .where(eq(jobs.id, id ?? ""));
  return Number(found?.left ?? Number.NaN);
}

/** Waits until the database's clock says a job's lease has run out. */
async function leaseRunsOut(id: string | null): Promise<void> {
  while ((await leaseLeft(id)) >= 0) await new Promise((resolve) => setTimeout(resolve, 20));
}

let kinds = 0;
const kind = () => `test-${++kinds}`;

describe("job leases", () => {
  it("lets a run whose lease ran out change nothing when it ends", async () => {
    const name = kind();
    const first = queue({ leaseMs: SHORT_LEASE_MS });
    const second = queue();
    const stalled = blocking();
    first.register(name, stalled.handler);
    second.register(name, async () => {
      throw new NoviError("datasource-unavailable", "The database did not answer.");
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });

    const firstRun = first.runNext();
    await stalled.started;
    expect(await row(id)).toMatchObject({ status: "running", attempts: 1 });

    // The first server stalls past its lease; the second takes the job and its run fails.
    await leaseRunsOut(id);
    expect(await second.runNext()).toBe(true);
    expect(await row(id)).toMatchObject({
      status: "queued",
      attempts: 2,
      lastError: "The database did not answer.",
    });

    stalled.release();
    await firstRun;
    expect(await row(id)).toMatchObject({
      status: "queued",
      attempts: 2,
      lastError: "The database did not answer.",
    });
  });

  it("renews a running job's lease, so another server does not take it", async () => {
    const name = kind();
    // Renewed thirty times before it would run out, so late renewals of a busy machine reach it too.
    const leaseMs = 1_500;
    const renewMs = leaseMs / 30;
    const first = queue({ leaseMs, renewMs });
    const second = queue();
    const working = blocking();
    first.register(name, working.handler);
    second.register(name, async () => {
      throw new Error("The second server must not run it.");
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    const running = first.runNext();
    await working.started;
    const lease = async () => {
      const [read] = await server.services.db
        .select({
          at: sql<number>`(extract(epoch from now()) * 1000)::float8`,
          until: sql<number>`(extract(epoch from ${jobs.leaseExpiresAt}) * 1000)::float8`,
        })
        .from(jobs)
        .where(eq(jobs.id, id ?? ""));
      if (!read) throw new Error("The job is gone.");
      return read;
    };

    // Renewed again and again, each renewal written: at least five times, and until the database's
    // clock is a whole lease past the end of the one the claim took.
    const claimed = await lease();
    let last = claimed;
    for (let renewals = 0; renewals < 5 || last.at <= claimed.until + leaseMs; renewals++) {
      const { until } = last;
      last = await inRounds(lease, (now) => now.until > until, `renewal ${renewals + 1}`);
    }
    expect(await second.runNext()).toBe(false);
    expect(await row(id)).toMatchObject({ status: "running", attempts: 1 });

    working.release();
    await running;
    expect(await row(id)).toMatchObject({ status: "done", attempts: 1, claimToken: null });
  });

  it("tells a run that lost its lease, and leaves the job to the run that has it", async () => {
    const name = kind();
    const first = queue({ renewMs: 20 });
    let reason: unknown = null;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    first.register(name, async (_payload, run) => {
      started();
      await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve()));
      reason = run.signal.reason;
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    const firstRun = first.runNext();
    await running;

    // Another server claims it, as it would once this run's lease had run out.
    await server.services.db
      .update(jobs)
      .set({ claimToken: "another-server", attempts: 2, lockedBy: "another" })
      .where(eq(jobs.id, id ?? ""));
    await firstRun;
    expect(String((reason as Error | null)?.message)).toMatch(/lease ran out/);
    expect(await row(id)).toMatchObject({
      status: "running",
      attempts: 2,
      claimToken: "another-server",
      lockedBy: "another",
    });
  });

  it("tells a run in a transaction whether the job is still its own, and holds it so", async () => {
    const name = kind();
    const [first, second] = [queue({ leaseMs: SHORT_LEASE_MS }), queue()];
    const { db } = server.services;
    const held: boolean[] = [];
    const lapsed = blocking();
    first.register(name, async (payload, run) => {
      held.push(await db.transaction((tx) => run.holds(tx)));
      await lapsed.handler(payload, run);
      held.push(await db.transaction((tx) => run.holds(tx)));
    });
    second.register(name, async (_payload, run) => {
      held.push(await db.transaction((tx) => run.holds(tx)));
    });
    const id = await server.services.jobs.enqueue(db, { kind: name });
    const run = first.runNext();
    leftRunning.push(run);
    await lapsed.started;
    await db
      .update(jobs)
      .set({ leaseExpiresAt: sql`now() - interval '1 second'` })
      .where(eq(jobs.id, id ?? ""));
    expect(await second.runNext()).toBe(true);
    lapsed.release();
    await run;
    // Its own, then the second's, then no longer its own.
    expect(held).toEqual([true, true, false]);
  });

  it("stops a run whose database a newer release upgraded, and renews its lease no more", async () => {
    const name = kind();
    let schema: Readiness = { ok: true };
    const first = queue({ renewMs: 20, ready: async () => schema });
    let reason: unknown = null;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    first.register(name, async (_payload, run) => {
      started();
      await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve()));
      reason = run.signal.reason;
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    const firstRun = first.runNext();
    await running;
    const [held] = await server.services.db
      .select({ lease: jobs.leaseExpiresAt })
      .from(jobs)
      .where(eq(jobs.id, id ?? ""));
    schema = { ok: false, reason: "Upgraded.", needs: { release: "9.9.9" } };
    await firstRun;
    expect(String((reason as Error | null)?.message)).toMatch(/newer release of Novi upgraded/);
    // Its lease is where the last renewal left it, for a newer server to take once it runs out.
    const [after] = await server.services.db
      .select({ lease: jobs.leaseExpiresAt, status: jobs.status })
      .from(jobs)
      .where(eq(jobs.id, id ?? ""));
    expect(after?.status).toBe("running");
    expect(after?.lease?.getTime()).toBeGreaterThanOrEqual(held?.lease?.getTime() ?? 0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const [later] = await server.services.db
      .select({ lease: jobs.leaseExpiresAt })
      .from(jobs)
      .where(eq(jobs.id, id ?? ""));
    expect(later?.lease?.getTime()).toBe(after?.lease?.getTime());
  });

  it("counts an attempt at each claim, so a job whose server died runs out of them", async () => {
    const name = kind();
    const dying = queue({ leaseMs: SHORT_LEASE_MS });
    const dead = blocking();
    dying.register(name, dead.handler);
    const id = await server.services.jobs.enqueue(server.services.db, {
      kind: name,
      maxAttempts: 1,
    });
    leftRunning.push(dying.runNext());
    await dead.started;

    await leaseRunsOut(id);
    const other = queue();
    other.register(name, async () => {
      throw new Error("A job with no attempts left must not run again.");
    });
    expect(await other.runNext()).toBe(false);
    expect(await row(id)).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "The server running it stopped before it finished, and it has no attempts left.",
    });
  });
  it("judges a lease by the database's clock, whatever the servers' clocks say", async () => {
    const name = kind();
    const minutes = (n: number): Clock => ({ now: () => new Date(Date.now() + n * 60_000) });
    // The server that claims it runs 2.5 minutes behind; another runs as far ahead, a third behind.
    const first = queue({ leaseMs: SHORT_LEASE_MS, clock: minutes(-2.5) });
    const ahead = queue({ clock: minutes(2.5) });
    const behind = queue({ clock: minutes(-2.5) });
    const working = blocking();
    first.register(name, working.handler);
    let ranAhead = 0;
    ahead.register(name, async () => {
      ranAhead++;
    });
    let ranBehind = 0;
    behind.register(name, async () => {
      ranBehind++;
    });
    const id = await first.enqueue(server.services.db, { kind: name, runAt: new Date(0) });
    const running = first.runNext();
    await working.started;

    // Within the lease, the server ahead leaves the job to its claim.
    expect(await leaseLeft(id)).toBeGreaterThan(0);
    expect(await ahead.runNext()).toBe(false);
    expect(ranAhead).toBe(0);
    expect(await row(id)).toMatchObject({ status: "running", attempts: 1 });

    // Once the database says it ran out, the server behind takes it without waiting for its own clock.
    await leaseRunsOut(id);
    expect(await behind.runNext()).toBe(true);
    expect(ranBehind).toBe(1);
    expect(await row(id)).toMatchObject({ status: "done", attempts: 2 });

    working.release();
    await running;
    expect(await row(id)).toMatchObject({ status: "done", attempts: 2 });
  });
});

describe.skipIf(!hasPostgres)(`claims ${ON_REAL_SESSIONS}`, () => {
  it("lets three servers claim each of 300 jobs once", async () => {
    const database = await freshDatabase();
    try {
      const handles = await Promise.all([0, 1, 2].map(() => database.open({ poolSize: 4 })));
      await (handles[0] as (typeof handles)[number]).migrate();
      const counts = new Map<string, number>();
      const queues = handles.map((handle) => {
        const made = queue({ db: handle.db, clock: { now: () => new Date() } });
        made.register("count", async (_payload, run) => {
          counts.set(run.id, (counts.get(run.id) ?? 0) + 1);
          await new Promise((resolve) => setTimeout(resolve, 1));
        });
        return made;
      });
      const first = handles[0] as (typeof handles)[number];
      for (let index = 0; index < 300; index++) {
        await (queues[0] as (typeof queues)[number]).enqueue(first.db, { kind: "count" });
      }
      // Four lanes on each server claim at once, as busy servers' runners would.
      await Promise.all(
        queues.flatMap((each) =>
          Array.from({ length: 4 }, async () => {
            while (await each.runNext()) {}
          }),
        ),
      );
      expect(counts.size).toBe(300);
      expect([...counts.values()].filter((count) => count !== 1)).toEqual([]);
      const rows = await first.db
        .select({ status: jobs.status, attempts: jobs.attempts })
        .from(jobs);
      expect(rows.every((each) => each.status === "done" && each.attempts === 1)).toBe(true);
    } finally {
      await database.drop();
    }
  });
});

describe("deadlines", () => {
  it("tries a failed job again later, and fails at once one whose failure would repeat", async () => {
    const name = kind();
    const runner = queue();
    const failures = [
      new NoviError("datasource-unavailable", "The service did not answer."),
      new WouldRepeat(new NoviError("datasource-unavailable", "A value does not fit its column.")),
    ];
    runner.register(name, async () => {
      throw failures.shift();
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    const before = server.clock.now().getTime();
    expect(await runner.runNext()).toBe(true);
    const retried = await row(id);
    expect(retried).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: "The service did not answer.",
    });
    expect(retried?.runAt.getTime()).toBe(before + 30_000);

    server.clock.advance(30_000);
    expect(await runner.runNext()).toBe(true);
    // Its third attempt is left unused: another would meet the same failure.
    expect(await row(id)).toMatchObject({
      status: "failed",
      attempts: 2,
      maxAttempts: 3,
      lastError: "A value does not fit its column.",
    });
    expect(await runner.runNext()).toBe(false);
  });

  it("leaves a job to the server that may take it, however often another looks first", async () => {
    const name = kind();
    const [without, having] = [queue(), queue()];
    const ran: string[] = [];
    let may = sql`false`;
    without.register(name, async () => void ran.push("without"), { mayTake: () => may });
    having.register(name, async () => void ran.push("having"), { mayTake: () => undefined });
    // Judged on the job's own row, and for its kind alone.
    const other = kind();
    without.register(other, async () => void ran.push("other"));
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    await server.services.jobs.enqueue(server.services.db, { kind: other });
    expect(await without.runNext()).toBe(true);
    for (let turn = 0; turn < 5; turn++) expect(await without.runNext()).toBe(false);
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 0, lastError: null });
    expect(await having.runNext()).toBe(true);
    expect(await row(id)).toMatchObject({ status: "done", attempts: 1 });

    const next = await server.services.jobs.enqueue(server.services.db, { kind: name });
    may = sql`${jobs.createdAt} < now() - interval '1 minute'`;
    expect(await without.runNext()).toBe(false);
    await server.services.db
      .update(jobs)
      .set({ createdAt: sql`now() - interval '2 minutes'` })
      .where(eq(jobs.id, next ?? ""));
    expect(await without.runNext()).toBe(true);
    expect(ran).toEqual(["other", "having", "without"]);
  });

  it("stops a handler at its deadline, and the job fails saying so", async () => {
    const name = kind();
    const runner = queue();
    let aborted = false;
    runner.register(
      name,
      async (_payload, run) => {
        await new Promise<void>((resolve) => run.signal.addEventListener("abort", () => resolve()));
        aborted = true;
        throw run.signal.reason;
      },
      { timeoutMs: 50 },
    );
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    expect(await runner.runNext()).toBe(true);
    expect(aborted).toBe(true);
    expect(await row(id)).toMatchObject({
      status: "queued",
      attempts: 1,
      lastError: "It ran past its time limit of 1 second.",
    });
  });

  it("ends the run of a handler that does not stop, after a grace", async () => {
    const name = kind();
    const runner = queue({ stopGraceMs: 50 });
    const stuck = blocking();
    runner.register(name, stuck.handler, { timeoutMs: 50 });
    const id = await server.services.jobs.enqueue(server.services.db, {
      kind: name,
      maxAttempts: 1,
    });
    // The handler never ends. Its limit stops it, and the grace ends its run, each when it is due.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = runner.runNext();
    try {
      const signal = await stuck.started;
      await vi.advanceTimersByTimeAsync(49);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(49);
      expect(await settled(running)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    expect(await running).toBe(true);
    expect(await row(id)).toMatchObject({
      status: "failed",
      lastError: "It ran past its time limit of 1 second.",
    });
  });
});

it("a kind with its own limit runs beside the default queue and leaves its other work waiting", async () => {
  const q = queue(),
    held = blocking(),
    db = server.services.db;
  let active = 0,
    peak = 0,
    other = false;
  q.register(
    "slow",
    async (payload, run) => {
      peak = Math.max(++active, peak);
      await held.handler(payload, run);
      active--;
    },
    { concurrency: 1 },
  );
  q.register("other", async () => {
    other = true;
  });
  for (const kind of ["slow", "slow", "other"]) {
    await q.enqueue(db, { kind });
    server.clock.advance(1);
  }
  const running = q.runDue();
  try {
    await held.started;
    await waitFor(() => other, "the other kind's job");
    expect(peak).toBe(1);
  } finally {
    held.release();
    await running;
  }
  expect(await running).toBe(3);
});
