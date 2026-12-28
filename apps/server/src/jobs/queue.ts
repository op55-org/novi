import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { type Json, NoviError, newId, quotable } from "@novi/core";
import { and, asc, eq, gt, inArray, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { inTexts } from "../db/arrays.ts";
import type { Database, Executor, Readiness } from "../db/database.ts";
import { isUnreachable } from "../db/errors.ts";
import { DB_NOW } from "../db/now.ts";
import { jobs } from "../db/schema.ts";
import { noSignals, notifying, type Signals } from "../db/signals.ts";
import type { Clock } from "../platform/clock.ts";
import type { Logger } from "../platform/logger.ts";
import type { StopStep } from "../platform/stopping.ts";

/**
 * Background work as rows of `jobs`, claimed by one server at a time with
 * `FOR UPDATE SKIP LOCKED`, so replicas share a queue. A runner started
 * with the server claims due jobs and runs the periodic schedules (which
 * only enqueue jobs, deduplicated by key).
 *
 * **A job due when it is queued is taken at once.** The statement that
 * queues it tells every server (`notifying`), at the commit of its
 * transaction and never for one rolled back, and each server with a free
 * worker for its kind looks for it, once however many are told of together
 * and once more after them. A server that is busy with that kind looks
 * again as its worker ends. The runner also looks every few seconds by
 * itself: for jobs due later, those whose server died, and those whose
 * signal was lost, so a lost signal costs a job that wait and nothing else.
 *
 * **Jobs run at least once.** A claim writes a random claim token, counts
 * an attempt, and takes a lease, which the run renews while its handler
 * works. Leases are written and judged on the database's clock (`now()`),
 * as `servers.ts` does, so servers whose clocks differ agree on whose
 * lease has run out. A job whose lease runs out (its server died or stalled) is queued
 * again, or failed once its attempts are used up, and another server may
 * then run it while the first, if it was only stalled, is still working.
 * Only the run holding the claim token may renew the lease or record how
 * the job ended, so a run that lost its lease is told (its signal aborts)
 * and changes nothing. A run whose database a newer release upgraded while
 * it ran is told the same way at its next renewal, and renews no more, so
 * a server of that release takes the job once its lease runs out. Handlers
 * must therefore be safe to repeat, and should stop when their signal
 * aborts.
 *
 * **Every handler has a deadline** (`timeoutMs` when registered). At the
 * deadline its signal aborts; the job fails (and is retried while it has
 * attempts) once the handler stops, or after a short grace if it does not.
 *
 * **How a run ends, and what the queue does then:**
 *
 * | The run | The job |
 * | --- | --- |
 * | Its handler returns | Done |
 * | Its handler throws `WouldRepeat` (a failure another attempt would meet again) | Failed at once, its attempts left unused: what runs it next is whatever queues it (a schedule, a person) |
 * | Its handler throws anything else, or passes its deadline | Queued again after 30 s, then 2 minutes (the square of the attempt, in half minutes); failed once its attempts (3 unless enqueued with others) are used up |
 * | Its server dies or stalls past the lease (2 minutes, the database's clock) | Queued again at once by the next server to look, or failed once its attempts are used up |
 * | It lost its lease while it ran | Nothing: the run that has the job records how it ends |
 *
 * **A job may be another server's to take**: a kind can say which of its
 * jobs this server leaves alone (`mayTake`), judged in the statement that
 * claims, so a job left for the server that has what it needs is never
 * claimed by one that polls first. The condition must let the job go to
 * any server in the end.
 */

/**
 * A failure another attempt would meet again, thrown by a handler that has
 * recorded it where people read it: the job fails at once instead of being
 * retried. Its message is the failure's, in words for an administrator.
 */
export class WouldRepeat extends Error {
  constructor(failure: unknown) {
    super(
      failure instanceof NoviError
        ? failure.message
        : "The job failed; the server log has details.",
      { cause: failure },
    );
    this.name = "WouldRepeat";
  }
}

/** What a handler is given about the run. */
export interface JobRun {
  id: string;
  /** Which attempt this is, from 1. */
  attempt: number;
  /** Aborts at the handler's deadline, when the lease is lost, or when the server stops. */
  signal: AbortSignal;
  /**
   * Whether the job is still this run's, held so until the transaction
   * `tx` ends: until then it is given to no other run. For a write only the
   * run that has the job may make: `signal` says that the job was lost only
   * at the next renewal, up to half a minute after another run has it.
   */
  holds: (tx: Executor) => Promise<boolean>;
}

export type JobHandler = (payload: Record<string, Json>, run: JobRun) => Promise<void>;

export interface EnqueueOptions {
  kind: string;
  payload?: Record<string, Json>;
  /** Not before this time, but for `CLOCK_SLACK_MS`; now when absent. */
  runAt?: Date;
  /** At most one queued or running job has this key; another enqueue with it adds none. */
  dedupeKey?: string;
  /**
   * Whether a job already waiting with the key is brought forward to
   * `runAt`: what a person asks for does not wait out the pause a failed
   * attempt left. What asks by itself (a schedule) leaves the pause be.
   */
  sooner?: boolean;
  maxAttempts?: number;
}

export interface RegisterOptions {
  /** When present, reserve this many workers for the kind on each server, beside the default worker. */
  concurrency?: number;
  /** How long one run may take before its signal aborts; 15 minutes when absent. */
  timeoutMs?: number;
  /**
   * Which jobs of the kind this server may take now, as a condition on
   * their rows in `jobs`, asked for at each claim; every one when absent
   * or undefined.
   */
  mayTake?: () => SQL | undefined;
}

export interface JobQueue {
  /** Adds a job; returns its id, or null when a job with the same key is already waiting or running. */
  enqueue(executor: Executor, options: EnqueueOptions): Promise<string | null>;
  /** The id and status of the queued or running job with a key, if there is one. */
  pending(
    executor: Executor,
    dedupeKey: string,
  ): Promise<{ id: string; status: "queued" | "running" } | null>;
  /**
   * Frees a job's key before the job ends, in the transaction where its run
   * records that its work is over: the same key may be queued again as soon
   * as that is committed, and not only once the queue has marked the job done.
   */
  release(executor: Executor, id: string): Promise<void>;
  /** Says what runs jobs of a kind, and how long a run may take. */
  register(kind: string, handler: JobHandler, options?: RegisterOptions): void;
  /** Adds work the runner does every `everyMs` (typically enqueueing jobs). */
  schedule(name: string, everyMs: number, task: () => Promise<void>): void;
  /** Claims and runs one due job. Returns false when none was due. */
  runNext(): Promise<boolean>;
  /** Runs the schedules that are due, then due jobs until none is left. For tests and the runner. */
  runDue(): Promise<number>;
  /** Starts looking for work: when told of it, and every `pollMs`. */
  start(pollMs?: number): void;
  /** Stops looking and waits for the jobs in hand to finish. */
  stop(step?: StopStep): Promise<void>;
}

/** How long a claim holds a job before it counts as abandoned, unless renewed. */
export const JOB_LEASE_MS = 2 * 60_000;
/** How often a running job renews its lease. */
const RENEW_MS = 30_000;
/** A handler's deadline when it registers none. */
const DEFAULT_TIMEOUT_MS = 15 * 60_000;
/**
 * A job is due this long before its time: it is queued by one server's
 * clock and may be told to another whose clock is a little behind, which
 * would otherwise find it not due yet.
 */
const CLOCK_SLACK_MS = 1_000;
/** How long a handler whose signal aborted has to stop before the run is ended without it. */
const STOP_GRACE_MS = 30_000;

export interface JobQueueOptions {
  db: Database;
  clock: Clock;
  logger: Logger;
  /**
   * Whether the database has the schema this release expects. While it does
   * not (a newer release has upgraded it: `needs`), nothing is scheduled or
   * claimed, and a run under way stops at its next renewal.
   */
  ready?: () => Promise<Readiness>;
  /** What tells the runner of a job as it is queued; without it, the runner looks now and then. */
  signals?: Signals;
  /** The lease, its renewal, and the grace after a deadline, in milliseconds; tests shorten them. */
  leaseMs?: number;
  renewMs?: number;
  stopGraceMs?: number;
}

/** A time limit in words: `15 minutes`, `1 second`. */
function duration(ms: number): string {
  const [amount, unit] =
    ms >= 60_000
      ? [Math.round(ms / 60_000), "minute"]
      : [Math.max(1, Math.round(ms / 1000)), "second"];
  return `${amount} ${unit}${amount === 1 ? "" : "s"}`;
}

/** Why a run ended without its handler's own result. */
class RunEnded extends Error {
  readonly reason: "deadline" | "lease" | "stopping";
  constructor(reason: "deadline" | "lease" | "stopping", message: string) {
    super(message);
    this.reason = reason;
  }
}

/** The workers of one kind on this server, or those of every kind without its own (`kind` is null). */
interface Lane {
  kind: string | null;
  limit: number;
  /** Workers looking for a job or running one. */
  busy: number;
  /** Jobs told of that no worker has looked for since; counted up to `limit`, as no more can look. */
  told: number;
}

export function createJobQueue(deps: JobQueueOptions): JobQueue {
  const { db, clock, logger, signals = noSignals } = deps;
  const leaseMs = deps.leaseMs ?? JOB_LEASE_MS;
  const renewMs = deps.renewMs ?? RENEW_MS;
  const stopGraceMs = deps.stopGraceMs ?? STOP_GRACE_MS;
  const worker = `${hostname()}:${process.pid}:${newId().slice(-8)}`;
  const handlers = new Map<
    string,
    { handler: JobHandler; timeoutMs: number; mayTake: RegisterOptions["mayTake"] }
  >();
  const schedules: { name: string; everyMs: number; task: () => Promise<void>; nextAt: number }[] =
    [];
  const everyOther: Lane = { kind: null, limit: 1, busy: 0, told: 0 };
  /** The kinds with workers of their own. */
  const separate = new Map<string, Lane>();
  const lanes = () => [everyOther, ...separate.values()];
  const active = new Set<Promise<number>>();
  const current = new Map<string, string>();
  const scheduling = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> = Promise.resolve();
  /** Looking for the jobs told of, while the server asks whether it may; null otherwise. */
  let waking: Promise<unknown> | null = null;
  let deafen = () => {};
  let stopped = false;
  /** What pauses the work, once it has been said: a database that does not answer, or its schema. */
  let paused: "database" | "schema" | null = null;
  /** Aborts the run in hand when the server stops. */
  let stopping = new AbortController();

  /** The end of a lease taken or renewed now, on the database's clock. */
  const leaseEnd = () => sql`now() + make_interval(secs => ${leaseMs / 1000})`;

  const enqueue: JobQueue["enqueue"] = async (executor, options) => {
    const now = clock.now();
    const id = newId(now.getTime());
    const runAt = options.runAt ?? now;
    // Its id makes each told apart: the database tells equal ones of a transaction once.
    const told = {
      id: jobs.id,
      told: runAt <= now ? notifying("novi_jobs", `${id} ${options.kind}`) : sql`null`,
    };
    const inserted = await executor
      .insert(jobs)
      .values({
        id,
        kind: options.kind,
        payload: options.payload ?? {},
        status: "queued",
        runAt,
        maxAttempts: options.maxAttempts ?? 3,
        dedupeKey: options.dedupeKey ?? null,
        // The database's clock: how long a job has waited is judged by several servers.
        createdAt: DB_NOW,
      })
      .onConflictDoNothing()
      .returning(told);
    const added = inserted[0]?.id ?? null;
    if (added === null && options.sooner === true && options.dedupeKey !== undefined) {
      await executor
        .update(jobs)
        .set({ runAt })
        .where(
          and(
            eq(jobs.dedupeKey, options.dedupeKey),
            eq(jobs.status, "queued"),
            gt(jobs.runAt, runAt),
          ),
        )
        .returning(told);
    }
    return added;
  };

  /**
   * Queues again, or fails once its attempts are used up, every running job
   * whose lease has run out by the database's clock: its server stopped or
   * stalled.
   */
  async function reclaimExpired(now: Date): Promise<void> {
    const exhausted = sql`${jobs.attempts} >= ${jobs.maxAttempts}`;
    const expired = await db
      .update(jobs)
      .set({
        status: sql`case when ${exhausted} then 'failed' else 'queued' end`,
        claimToken: null,
        lockedBy: null,
        leaseExpiresAt: null,
        runAt: now,
        finishedAt: sql`case when ${exhausted} then ${now.toISOString()}::timestamptz else null end`,
        lastError: sql`case when ${exhausted}
          then 'The server running it stopped before it finished, and it has no attempts left.'
          else 'The server running it stopped before it finished; it was queued again.' end`,
      })
      .where(and(eq(jobs.status, "running"), lt(jobs.leaseExpiresAt, sql`now()`)))
      .returning({ id: jobs.id, kind: jobs.kind, status: jobs.status });
    for (const job of expired) {
      logger.warn("A background job's server stopped before it finished.", {
        jobId: job.id,
        kind: job.kind,
        status: job.status,
      });
    }
  }

  async function claim(kind?: string | null) {
    const now = clock.now();
    // A condition is read only for its own kind's jobs: it may rely on what their payloads hold.
    const mine = [...handlers].flatMap(([each, { mayTake }]) => {
      const condition = mayTake?.();
      return condition === undefined
        ? []
        : [sql`case when ${jobs.kind} = ${each} then ${condition} else true end`];
    });
    const next = db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "queued"),
          lte(jobs.runAt, new Date(now.getTime() + CLOCK_SLACK_MS)),
          kind === undefined
            ? undefined
            : kind === null
              ? sql`not (${inTexts(jobs.kind, [...separate.keys()])})`
              : eq(jobs.kind, kind),
          ...mine,
        ),
      )
      .orderBy(asc(jobs.runAt), asc(jobs.id))
      .limit(1)
      .for("update", { skipLocked: true });
    const [job] = await db
      .update(jobs)
      .set({
        status: "running",
        lockedBy: worker,
        lockedAt: now,
        claimToken: randomBytes(16).toString("hex"),
        attempts: sql`${jobs.attempts} + 1`,
        leaseExpiresAt: leaseEnd(),
      })
      .where(inArray(jobs.id, next))
      .returning();
    return job;
  }

  /** Writes how a run ended, only while it still holds its claim. Returns false when it no longer did. */
  async function finish(
    id: string,
    token: string,
    values: Partial<typeof jobs.$inferInsert>,
  ): Promise<boolean> {
    const updated = await db
      .update(jobs)
      .set({ ...values, claimToken: null, lockedBy: null, leaseExpiresAt: null })
      .where(and(eq(jobs.id, id), eq(jobs.claimToken, token), eq(jobs.status, "running")))
      .returning({ id: jobs.id });
    return updated.length > 0;
  }

  /**
   * Runs a handler until it settles, or until its signal has been aborted
   * for `stopGraceMs` without it settling.
   */
  async function runHandler(
    handler: JobHandler,
    payload: Record<string, Json>,
    run: JobRun,
  ): Promise<void> {
    const work = handler(payload, run);
    let giveUp: NodeJS.Timeout | undefined;
    const abandoned = new Promise<never>((_, reject) => {
      const start = () => {
        giveUp = setTimeout(() => {
          const reason = run.signal.reason;
          reject(reason instanceof RunEnded ? reason : new RunEnded("stopping", "It was stopped."));
        }, stopGraceMs);
        giveUp.unref();
      };
      if (run.signal.aborted) start();
      else run.signal.addEventListener("abort", start, { once: true });
    });
    abandoned.catch(() => {});
    try {
      await Promise.race([work, abandoned]);
    } finally {
      clearTimeout(giveUp);
    }
  }

  async function runNext(kind?: string | null): Promise<boolean> {
    const job = await claim(kind);
    if (!job) return false;
    current.set(job.id, handlers.has(job.kind) ? job.kind : "unregistered");
    try {
      return await runClaimed(job);
    } finally {
      current.delete(job.id);
    }
  }

  async function runClaimed(job: typeof jobs.$inferSelect): Promise<boolean> {
    const token = job.claimToken;
    if (token === null) throw new Error("A claimed job has no claim token.");
    const attempt = job.attempts;
    const registered = handlers.get(job.kind);
    const timeoutMs = registered?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, stopping.signal]);
    let lost = false;
    const holds = async (tx: Executor): Promise<boolean> => {
      const found = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(eq(jobs.id, job.id), eq(jobs.claimToken, token), eq(jobs.status, "running")))
        .for("share");
      return found.length > 0;
    };

    const deadline = setTimeout(() => {
      controller.abort(
        new RunEnded("deadline", `It ran past its time limit of ${duration(timeoutMs)}.`),
      );
    }, timeoutMs);
    deadline.unref();
    let renewing: Promise<void> = Promise.resolve();
    const renewal = setInterval(() => {
      renewing = renewing.then(async () => {
        if (lost) return;
        try {
          const schema = await deps.ready?.();
          if (schema && !schema.ok && schema.needs !== undefined) {
            lost = true;
            controller.abort(
              new RunEnded(
                "lease",
                "A newer release of Novi upgraded the database; a server of that release runs it again.",
              ),
            );
            return;
          }
          const renewed = await db
            .update(jobs)
            .set({ leaseExpiresAt: leaseEnd() })
            .where(and(eq(jobs.id, job.id), eq(jobs.claimToken, token), eq(jobs.status, "running")))
            .returning({ id: jobs.id });
          if (renewed.length === 0) {
            lost = true;
            controller.abort(
              new RunEnded("lease", "Its lease ran out and another server may be running it."),
            );
          }
        } catch (error) {
          logger.warn("Renewing a background job's lease failed.", { jobId: job.id, error });
        }
      });
    }, renewMs);
    renewal.unref();

    let failure: unknown = null;
    try {
      if (!registered) throw new Error(`No handler for jobs of kind "${job.kind}".`);
      await runHandler(registered.handler, job.payload, { id: job.id, attempt, signal, holds });
    } catch (error) {
      failure = error;
    } finally {
      clearTimeout(deadline);
      clearInterval(renewal);
      await renewing;
    }
    if (failure === null && signal.aborted && signal.reason instanceof RunEnded) {
      failure = signal.reason;
    }
    if (lost) {
      logger.warn("A background job lost its lease; what it did is left to the run that has it.", {
        jobId: job.id,
        kind: job.kind,
        attempt,
      });
      return true;
    }

    if (failure === null) {
      const recorded = await finish(job.id, token, {
        status: "done",
        finishedAt: clock.now(),
        lastError: null,
      });
      if (!recorded)
        logger.warn("A background job's claim was gone when it finished.", { jobId: job.id });
      return true;
    }

    const message =
      failure instanceof RunEnded || failure instanceof NoviError || failure instanceof WouldRepeat
        ? // It may quote a service's words, which must not keep the job from being recorded.
          quotable(failure.message)
        : "The job failed; the server log has details.";
    const retry = attempt < job.maxAttempts && !(failure instanceof WouldRepeat);
    logger.warn("A background job failed.", {
      jobId: job.id,
      kind: job.kind,
      attempt,
      retry,
      error: failure,
    });
    const recorded = await finish(job.id, token, {
      status: retry ? "queued" : "failed",
      lastError: message,
      runAt: retry ? new Date(clock.now().getTime() + attempt * attempt * 30_000) : job.runAt,
      finishedAt: retry ? null : clock.now(),
    });
    if (!recorded)
      logger.warn("A background job's claim was gone when it failed.", { jobId: job.id });
    return true;
  }

  /** Says why looking for work, or writing how a job ended, failed. The next poll looks again. */
  function runnerFailed(error: unknown) {
    // A moment without the database is no fault of the runner's: all that asks something of it meets one.
    if (isUnreachable(error))
      logger.warn("The job runner could not reach the database.", { error });
    else logger.error("The job runner failed.", { error });
  }

  /**
   * One worker: runs a lane's due jobs until a look finds none and no job
   * was told of since that look began. A job is told of once its
   * transaction commits, so the look after finds it.
   */
  async function work(lane: Lane): Promise<number> {
    lane.busy++;
    try {
      for (let count = 0; ; ) {
        if (stopped) return count;
        if (lane.told > 0) lane.told--;
        if (await runNext(lane.kind)) count++;
        else if (lane.told === 0) return count;
      }
    } finally {
      // With the last look at `told`, so that a job told of next finds the worker free.
      lane.busy--;
    }
  }

  function begin(lane: Lane): Promise<number> {
    const task = work(lane).finally(() => active.delete(task));
    active.add(task);
    return task;
  }

  /** Whether work may begin: the database answers with this release's schema. Says when that changes. */
  async function mayWork(): Promise<boolean> {
    if (!deps.ready) return true;
    const schema = await deps.ready();
    if (!schema.ok) {
      const by = schema.unreachable ? "database" : "schema";
      if (paused !== by) {
        const { reason } = schema;
        if (by === "database") logger.warn("Background work is paused.", { reason });
        else logger.error("Background work is paused.", { reason });
      }
      paused = by;
      return false;
    }
    if (paused !== null) logger.info("Background work resumes.");
    paused = null;
    return true;
  }

  /** Runs the schedules that are due, and hands on the jobs whose server died; false while no work may begin. */
  async function upkeep(): Promise<boolean> {
    if (!(await mayWork())) return false;
    const now = clock.now();
    for (const schedule of schedules) {
      if (now.getTime() < schedule.nextAt) continue;
      schedule.nextAt = now.getTime() + schedule.everyMs;
      try {
        scheduling.add(schedule.name);
        await schedule.task();
      } catch (error) {
        logger.warn("A schedule failed.", { schedule: schedule.name, error });
      } finally {
        scheduling.delete(schedule.name);
      }
    }
    await reclaimExpired(clock.now());
    return true;
  }

  /** Every free worker looks for a job; the number each ran, once it ends. */
  const beginAll = () =>
    lanes().flatMap((lane) => Array.from({ length: lane.limit - lane.busy }, () => begin(lane)));

  /** One look of the runner's own, which waits for no job: it comes again even while every worker of a kind is busy. */
  async function poll(): Promise<void> {
    if (await upkeep()) for (const task of beginAll()) void task.catch(runnerFailed);
  }

  async function runDue(): Promise<number> {
    if (!(await upkeep())) return 0;
    // A job may queue one for another lane, whose worker has ended by then.
    for (let ran = 0; ; ) {
      const counts = await Promise.all(beginAll());
      const more = counts.reduce((sum, count) => sum + count, 0);
      if (more === 0) return ran;
      ran += more;
    }
  }

  /**
   * A job was queued, here or by another server: a free worker of its lane
   * looks for it, or the next to end does. Those told of while the server
   * asks whether it may work are looked for together.
   */
  function toldOf(payload: string) {
    const lane = separate.get(payload.slice(payload.indexOf(" ") + 1)) ?? everyOther;
    lane.told = Math.min(lane.limit, lane.told + 1);
    if (waking !== null || lane.busy === lane.limit) return;
    waking = mayWork()
      .then((may) => {
        waking = null;
        if (!may) return;
        for (const each of lanes()) {
          const free = Math.min(each.told, each.limit - each.busy);
          for (let n = 0; n < free; n++) void begin(each).catch(runnerFailed);
        }
      })
      .catch((error) => {
        waking = null;
        runnerFailed(error);
      });
  }

  return {
    enqueue,
    async pending(executor, dedupeKey) {
      const [row] = await executor
        .select({ id: jobs.id, status: jobs.status })
        .from(jobs)
        .where(
          and(
            eq(jobs.dedupeKey, dedupeKey),
            or(eq(jobs.status, "queued"), eq(jobs.status, "running")),
          ),
        );
      if (!row || (row.status !== "queued" && row.status !== "running")) return null;
      return { id: row.id, status: row.status };
    },
    async release(executor, id) {
      await executor.update(jobs).set({ dedupeKey: null }).where(eq(jobs.id, id));
    },
    register(kind, handler, options = {}) {
      if (handlers.has(kind)) throw new Error(`Jobs of kind "${kind}" already have a handler.`);
      if (options.concurrency !== undefined) {
        if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1)
          throw new Error("Choose a positive whole number of workers.");
        separate.set(kind, { kind, limit: options.concurrency, busy: 0, told: 0 });
      }
      handlers.set(kind, {
        handler,
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        mayTake: options.mayTake,
      });
    },
    schedule(name, everyMs, task) {
      schedules.push({ name, everyMs, task, nextAt: 0 });
    },
    async runNext() {
      await reclaimExpired(clock.now());
      return runNext();
    },
    runDue,
    start(pollMs = 5_000) {
      stopped = false;
      if (stopping.signal.aborted) stopping = new AbortController();
      deafen = signals.subscribe("novi_jobs", toldOf);
      const tick = () => {
        running = poll()
          .catch(runnerFailed)
          .finally(() => {
            if (!stopped) timer = setTimeout(tick, pollMs);
          });
      };
      tick();
    },
    async stop(step) {
      step?.(() => {
        const pending = [
          ...Array.from(current, ([id, kind]) => `job ${kind} ${id}`),
          ...Array.from(scheduling, (name) => `schedule ${name}`),
        ];
        return pending.length ? pending : ["job runner"];
      });
      stopped = true;
      deafen();
      if (timer) clearTimeout(timer);
      stopping.abort(new RunEnded("stopping", "The server stopped while it ran."));
      await running;
      await waking;
      await Promise.allSettled(active);
    },
  };
}

/** Deletes finished jobs older than a week, on the clock they were queued by. */
export async function pruneJobs(db: Executor): Promise<void> {
  await db
    .delete(jobs)
    .where(
      and(
        or(eq(jobs.status, "done"), eq(jobs.status, "failed")),
        lt(jobs.createdAt, sql`now() - interval '7 days'`),
      ),
    );
}
