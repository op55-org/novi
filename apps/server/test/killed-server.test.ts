import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { jobs } from "../src/db/schema.ts";
import { createJobQueue, type JobQueue } from "../src/jobs/queue.ts";
import { giveUpClaims } from "../src/jobs/schedule.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { startCluster } from "./support/cluster.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";

/**
 * The jobs of a server that was killed, as the next one starts: taken up at
 * once by a server alone on its database, and left to their leases, which
 * outlast these tests, where others may be up.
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

it.each([1, 3])(
  "a job that stops the server at each start, though a schedule asks for it too, runs only the %i times it may be tried",
  async (maxAttempts) => {
    const { db } = counted.database;
    await db.delete(jobs);
    const start = async () => {
      await giveUpClaims({ db });
      const queue = createJobQueue({ db, logger: memoryLogger() });
      queue.schedule("ask", 60_000, async () => {
        await queue.enqueue(db, { kind: KIND, dedupeKey: KIND, maxAttempts });
      });
      return queue;
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt++)
      expect(await takesJob(await start())).toBe(attempt);

    const last = await start();
    last.register(KIND, async () => {
      throw new Error("It has no attempts left.");
    });
    expect(await last.runDue()).toBe(0);
    expect(await db.select().from(jobs)).toMatchObject([
      { status: "failed", attempts: maxAttempts, lockedBy: null },
    ]);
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
