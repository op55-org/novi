import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { jobs } from "../src/db/schema.ts";
import { createJobQueue, type JobQueue } from "../src/jobs/queue.ts";
import { giveUpClaims } from "../src/jobs/schedule.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { startCluster } from "./support/cluster.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";

/**
 * The jobs of a server that was killed, as the next one starts: first
 * attempts are taken up at once by a server alone on its database; all others
 * are left to their leases, which outlast these tests.
 */

const KIND = "test";
let counted: CountedDatabase;
beforeAll(async () => {
  counted = await openCountedDatabase();
});
afterAll(() => counted.database.close());

/** Has a server take a job, and run it until the server is killed: it writes nothing more. */
const takesJob = (queue: JobQueue) =>
  new Promise<number>((started) => {
    queue.register(KIND, async (_payload, run) => {
      started(run.attempt);
      await new Promise<never>(() => {});
    });
    void queue.runDue();
  });

it.each([
  { attempts: 1, maxAttempts: 3, runs: 1 },
  // Either may be what stopped the server, so its lease is waited out.
  { attempts: 2, maxAttempts: 3, runs: 0 },
  { attempts: 1, maxAttempts: 1, runs: 0 },
])(
  "runs a job killed in attempt $attempts of $maxAttempts $runs times as the server starts",
  async ({ attempts, maxAttempts, runs }) => {
    const { db } = counted.database;
    await db.delete(jobs);
    const before = createJobQueue({ db, logger: memoryLogger() });
    await before.enqueue(db, { kind: KIND, maxAttempts });
    await takesJob(before);
    await db.update(jobs).set({ attempts });
    await giveUpClaims({ db });
    const next = createJobQueue({ db, logger: memoryLogger() });
    next.register(KIND, async () => {});
    expect(await next.runDue()).toBe(runs);
  },
);

it("a server that shares its database leaves the jobs of the others alone as it starts", async () => {
  const cluster = await startCluster({ servers: 1, statementLimit: 1 });
  try {
    const { services } = cluster.servers[0]?.novi ?? {};
    if (!services) throw new Error("No server.");
    const id = await services.jobs.enqueue(cluster.db, { kind: KIND });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running: Promise<number> = Promise.resolve(0);
    await new Promise<void>((started) => {
      services.jobs.register(KIND, async () => {
        started();
        await held;
      });
      running = services.jobs.runDue();
    });
    const next = await cluster.add();
    await cluster.servers[next]?.novi.services.jobs.runDue();
    const [job] = await cluster.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, id ?? ""));
    release();
    await running;
    expect(job).toMatchObject({ status: "running", attempts: 1 });
  } finally {
    await cluster.stop();
  }
});
