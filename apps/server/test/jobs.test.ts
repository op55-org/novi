import { NoviError } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jobs } from "../src/db/schema.ts";
import { createJobQueue, type JobHandler } from "../src/jobs/queue.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { createTestServer, type TestServer } from "./support/server.ts";

/**
 * Job leases: two queues over one database stand for two servers. A claim
 * counts an attempt and holds a lease the run renews; a run whose lease ran
 * out writes nothing when it ends; each handler has a deadline.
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

const LEASE_MS = 60_000;

function queue(options: { renewMs?: number; stopGraceMs?: number } = {}) {
  const logger = memoryLogger();
  const made = createJobQueue({
    db: server.services.db,
    clock: server.clock,
    logger,
    leaseMs: LEASE_MS,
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

let kinds = 0;
const kind = () => `test-${++kinds}`;

describe("job leases", () => {
  it("lets a run whose lease ran out change nothing when it ends", async () => {
    const name = kind();
    const first = queue();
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
    server.clock.advance(LEASE_MS + 1);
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
    const first = queue({ renewMs: 20 });
    const second = queue();
    const working = blocking();
    first.register(name, working.handler);
    second.register(name, async () => {
      throw new Error("The second server must not run it.");
    });
    const id = await server.services.jobs.enqueue(server.services.db, { kind: name });
    const running = first.runNext();
    await working.started;

    server.clock.advance(LEASE_MS - 10_000);
    await new Promise((resolve) => setTimeout(resolve, 150));
    server.clock.advance(20_000);
    // Past the lease the claim took, within the one it renewed.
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

  it("counts an attempt at each claim, so a job whose server died runs out of them", async () => {
    const name = kind();
    const dying = queue();
    const dead = blocking();
    dying.register(name, dead.handler);
    const id = await server.services.jobs.enqueue(server.services.db, {
      kind: name,
      maxAttempts: 1,
    });
    leftRunning.push(dying.runNext());
    await dead.started;

    server.clock.advance(LEASE_MS + 1);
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
});

describe("deadlines", () => {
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
    const started = Date.now();
    expect(await runner.runNext()).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await row(id)).toMatchObject({
      status: "failed",
      lastError: "It ran past its time limit of 1 second.",
    });
  });
});
