import { hostname } from "node:os";
import { type Json, NoviError, newId } from "@novi/core";
import { and, asc, eq, inArray, lt, lte, or } from "drizzle-orm";
import type { Database, Executor } from "../db/database.ts";
import { jobs } from "../db/schema.ts";
import type { Clock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";

/**
 * Background work as rows of `jobs`, claimed by one server at a time with
 * `FOR UPDATE SKIP LOCKED`, so replicas share a queue without repeating
 * work. A runner started with the server claims due jobs and runs the
 * periodic schedules (which only enqueue jobs, deduplicated by key).
 */

export type JobHandler = (
  payload: Record<string, Json>,
  job: { id: string; attempt: number },
) => Promise<void>;

export interface EnqueueOptions {
  kind: string;
  payload?: Record<string, Json>;
  /** Not before this time; now when absent. */
  runAt?: Date;
  /** At most one queued or running job has this key; another enqueue with it does nothing. */
  dedupeKey?: string;
  maxAttempts?: number;
}

export interface JobQueue {
  /** Adds a job; returns its id, or null when a job with the same key is already waiting or running. */
  enqueue(executor: Executor, options: EnqueueOptions): Promise<string | null>;
  /** Says what runs jobs of a kind. */
  register(kind: string, handler: JobHandler): void;
  /** Adds work the runner does every `everyMs` (typically enqueueing jobs). */
  schedule(name: string, everyMs: number, task: () => Promise<void>): void;
  /** Claims and runs one due job. Returns false when none was due. */
  runNext(): Promise<boolean>;
  /** Runs the schedules that are due, then due jobs until none is left. For tests and the runner. */
  runDue(): Promise<number>;
  /** Starts polling. */
  start(pollMs?: number): void;
  /** Stops polling and waits for the job in hand to finish. */
  stop(): Promise<void>;
}

/** A job running longer than this is taken to be abandoned (its server died) and queued again. */
const LEASE_MS = 30 * 60_000;

export function createJobQueue(deps: {
  db: Database;
  clock: Clock;
  logger: Logger;
  /**
   * Whether the database has the schema this release expects. While it does
   * not (a newer release has upgraded it), nothing is scheduled or claimed.
   */
  ready?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
}): JobQueue {
  const { db, clock, logger } = deps;
  let paused = false;
  const worker = `${hostname()}:${process.pid}:${newId().slice(-8)}`;
  const handlers = new Map<string, JobHandler>();
  const schedules: { name: string; everyMs: number; task: () => Promise<void>; nextAt: number }[] =
    [];
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = false;

  const enqueue: JobQueue["enqueue"] = async (executor, options) => {
    const now = clock.now();
    const id = newId(now.getTime());
    const inserted = await executor
      .insert(jobs)
      .values({
        id,
        kind: options.kind,
        payload: options.payload ?? {},
        status: "queued",
        runAt: options.runAt ?? now,
        maxAttempts: options.maxAttempts ?? 3,
        dedupeKey: options.dedupeKey ?? null,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: jobs.id });
    return inserted[0]?.id ?? null;
  };

  async function claim() {
    const now = clock.now();
    // Requeue jobs whose server stopped while running them.
    await db
      .update(jobs)
      .set({ status: "queued", lockedBy: null, lockedAt: null })
      .where(
        and(eq(jobs.status, "running"), lt(jobs.lockedAt, new Date(now.getTime() - LEASE_MS))),
      );
    const next = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.status, "queued"), lte(jobs.runAt, now)))
      .orderBy(asc(jobs.runAt), asc(jobs.id))
      .limit(1)
      .for("update", { skipLocked: true });
    const [job] = await db
      .update(jobs)
      .set({ status: "running", lockedBy: worker, lockedAt: now })
      .where(inArray(jobs.id, next))
      .returning();
    return job;
  }

  async function runNext(): Promise<boolean> {
    const job = await claim();
    if (!job) return false;
    const attempt = job.attempts + 1;
    const handler = handlers.get(job.kind);
    try {
      if (!handler) throw new Error(`No handler for jobs of kind "${job.kind}".`);
      await handler(job.payload, { id: job.id, attempt });
      await db
        .update(jobs)
        .set({
          status: "done",
          attempts: attempt,
          finishedAt: clock.now(),
          lockedBy: null,
          lastError: null,
        })
        .where(eq(jobs.id, job.id));
    } catch (error) {
      const message =
        error instanceof NoviError ? error.message : "The job failed; the server log has details.";
      const retry = attempt < job.maxAttempts;
      logger.warn("A background job failed.", {
        jobId: job.id,
        kind: job.kind,
        attempt,
        retry,
        error,
      });
      await db
        .update(jobs)
        .set({
          status: retry ? "queued" : "failed",
          attempts: attempt,
          lockedBy: null,
          lastError: message,
          runAt: retry ? new Date(clock.now().getTime() + attempt * attempt * 30_000) : job.runAt,
          finishedAt: retry ? null : clock.now(),
        })
        .where(eq(jobs.id, job.id));
    }
    return true;
  }

  async function runDue(): Promise<number> {
    if (deps.ready) {
      const schema = await deps.ready();
      if (!schema.ok) {
        if (!paused) logger.error("Background work is paused.", { reason: schema.reason });
        paused = true;
        return 0;
      }
      if (paused) logger.info("Background work resumes.");
      paused = false;
    }
    const now = clock.now().getTime();
    for (const schedule of schedules) {
      if (now < schedule.nextAt) continue;
      schedule.nextAt = now + schedule.everyMs;
      try {
        await schedule.task();
      } catch (error) {
        logger.warn("A schedule failed.", { schedule: schedule.name, error });
      }
    }
    let count = 0;
    while (!stopped && (await runNext())) count++;
    return count;
  }

  return {
    enqueue,
    register(kind, handler) {
      if (handlers.has(kind)) throw new Error(`Jobs of kind "${kind}" already have a handler.`);
      handlers.set(kind, handler);
    },
    schedule(name, everyMs, task) {
      schedules.push({ name, everyMs, task, nextAt: 0 });
    },
    runNext,
    runDue,
    start(pollMs = 5_000) {
      stopped = false;
      const tick = () => {
        running = runDue()
          .catch((error: unknown) => logger.error("The job runner failed.", { error }))
          .finally(() => {
            if (!stopped) timer = setTimeout(tick, pollMs);
          });
      };
      tick();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

/** Deletes finished jobs older than a week. */
export async function pruneJobs(db: Executor, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
  await db
    .delete(jobs)
    .where(and(or(eq(jobs.status, "done"), eq(jobs.status, "failed")), lt(jobs.createdAt, cutoff)));
}
