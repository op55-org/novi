import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { HISTORY_JOB, pruneHistoryOf, pruneOldHistory } from "../content/history.ts";
import { queueDueReads, READS_JOB, refreshQuestionReads } from "../content/reads.ts";
import {
  queueDueSyncs,
  SYNC_JOB_TIMEOUT_MS,
  SYNCS_AT_ONCE,
  syncDatasource,
  syncLost,
} from "../datasources/sync.ts";
import { maySync, showWorkingCopies, syncCopy, tidyCopies } from "../datasources/synced.ts";
import { DB_NOW } from "../db/now.ts";
import {
  dataSources,
  jobs,
  recentViews,
  sharedExecutions,
  signInAnswers,
  signInTransactions,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { pruneLinks } from "../identity/links.ts";
import { pruneRateLimits } from "../identity/rate-limit.ts";
import { pruneSessions } from "../identity/sessions.ts";
import { tidyStoredResults } from "../pipeline/store.ts";
import { createTurn } from "../platform/turn.ts";
import type { Services } from "../services.ts";
import { registerReports } from "../subscriptions/worker.ts";
import { tidyUploads } from "../uploads/files.ts";
import { pruneJobs } from "./queue.ts";
import { pruneKeptRecords } from "./retention.ts";
import { emptyTrash } from "./trash.ts";

/**
 * Ends the leases of the jobs that ran when the process before this one
 * ended, as a server alone on its database starts: in embedded mode it holds
 * the data directory, so that process is gone and has written its last. The
 * queue's first look then runs each again, or fails it once its attempts are
 * used up, as for any lease that ran out. A sync that will not run again is
 * told to its source in the same step. A start cut off before that look finds
 * the jobs still running, and does all of it again.
 */
export async function giveUpClaims(services: Pick<Services, "db">): Promise<void> {
  await transaction(services.db, async (tx) => {
    const left = await tx
      .update(jobs)
      .set({ leaseExpiresAt: new Date(0) })
      .where(eq(jobs.status, "running"))
      .returning();
    for (const { kind, payload, attempts, maxAttempts } of left) {
      if (kind === "sync" && attempts >= maxAttempts && typeof payload.datasourceId === "string")
        await syncLost(tx, payload.datasourceId);
    }
  });
}

/**
 * The kinds of background work and when they are queued:
 *
 * Each has a deadline, past which its signal aborts (see `queue.ts`).
 *
 * | Job | Does | Queued |
 * | --- | --- | --- |
 * | `sync` | Introspects one data source; a synced source's copy is read from its service and published first (`datasources/synced.ts`) | After it is added or its connection changes; then every `syncIntervalMinutes` |
 * | `profile` | Samples each field of one data source for its fingerprint (`pipeline/profile.ts`) | After each sync that succeeds |
 * | `subscription` | Reads an item as each recipient and records each handoff | At the next scheduled time, checked every 30 seconds, or on Send now |
 * | `prune` | Deletes expired sessions, links, counters, sign-in attempts, old jobs, recent items, stored results past their time or the bound, claims of statements ended an hour ago, history older than a year, and runs' records and audit events older than the settings keep (`retention.ts`) | Hourly |
 * | `empty-trash` | Deletes for good what has been in the trash longer than the settings say, and nothing while they say nothing (`trash.ts`) | Hourly |
 * | `history` | Keeps one question's or dashboard's last 100 snapshots (`content/history.ts`) | After a save past its 100th revision |
 * | `question-reads` | Works out again what one data source's questions read through keys, where it may have changed (`content/reads.ts`) | When its metadata changes, or a question those are built on does; and within five minutes of any change none was queued for |
 */
export function registerJobs(services: Services): void {
  registerReports(services);
  /**
   * Writing a synced copy, which this server does one at a time: the process
   * that writes one may use 1.5 GiB ("Engine hosts" in `docs/running.md`).
   */
  const copying = createTurn();
  services.jobs.register(
    "sync",
    async (payload, run) => {
      const id = payload.datasourceId;
      if (typeof id !== "string") throw new Error("A sync job needs a datasourceId.");
      const [source] = await services.db
        .select({ engine: dataSources.engine })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      if (source && services.syncedKinds.get(source.engine)) {
        const giveBack = await copying.take(run.signal);
        const abandoned = () => {
          services.logger.warn(
            "A synced source's sync did not stop when told to; the server's next copy no longer waits for it.",
            { datasourceId: id, jobId: run.id },
          );
          giveBack();
        };
        run.abandoned.addEventListener("abort", abandoned, { once: true });
        // The tables are read again only from a copy just published, by the sync that still holds
        // its claim: one whose job was taken from it, or that was stopped, reads and writes none.
        try {
          await syncCopy(services, id, {
            jobId: run.id,
            holdsJob: run.holds,
            signal: run.signal,
            afterPublish: (hold) => syncDatasource(services, id, { signal: run.signal, hold }),
          });
        } finally {
          run.abandoned.removeEventListener("abort", abandoned);
          giveBack();
        }
        return;
      }
      // A run that lost its job to another writes nothing over what that one says.
      await syncDatasource(services, id, { signal: run.signal, hold: run.holds });
    },
    {
      concurrency: SYNCS_AT_ONCE,
      timeoutMs: SYNC_JOB_TIMEOUT_MS,
      mayTake: (running) => maySync(services, running),
    },
  );
  services.membership?.onBeat(() => showWorkingCopies(services));

  services.jobs.register(HISTORY_JOB, async (payload) => {
    const { entityType, entityId } = payload;
    if ((entityType !== "question" && entityType !== "dashboard") || typeof entityId !== "string") {
      throw new Error("A history job needs an entityType and an entityId.");
    }
    await pruneHistoryOf(services.db, entityType, entityId);
  });

  services.jobs.register(
    READS_JOB,
    async (payload, run) => {
      const id = payload.datasourceId;
      if (typeof id !== "string") throw new Error("A question-reads job needs a datasourceId.");
      await refreshQuestionReads(services, id, run.signal);
    },
    { timeoutMs: 15 * 60_000 },
  );

  services.jobs.register(
    "prune",
    async (_payload, run) => {
      const now = services.clock.now();
      await pruneSessions(services);
      await pruneLinks(services);
      await pruneRateLimits(services);
      await pruneJobs(services.db);
      await services.db.delete(signInTransactions).where(lt(signInTransactions.expiresAt, DB_NOW));
      // A while past their end, so none goes while a sign-in that judged its time before is under way.
      await services.db
        .delete(signInAnswers)
        .where(lt(signInAnswers.expiresAt, sql`${DB_NOW} - interval '1 hour'`));
      await services.db
        .delete(recentViews)
        .where(lt(recentViews.viewedAt, new Date(now.getTime() - 90 * 24 * 60 * 60_000)));
      await tidyStoredResults(services.db, services.pipeline.limits.sharedCacheBytes);
      await pruneOldHistory(services.db, now);
      await pruneKeptRecords(services.db, now, { signal: run.signal });
      await services.db
        .delete(sharedExecutions)
        .where(
          and(
            inArray(sharedExecutions.status, ["done", "failed", "abandoned"]),
            lt(sharedExecutions.finishedAt, sql`now() - interval '1 hour'`),
          ),
        );
      // Claims whose server is long gone and that nobody took over.
      await services.db
        .delete(sharedExecutions)
        .where(lt(sharedExecutions.leaseExpiresAt, sql`now() - interval '1 hour'`));
    },
    { timeoutMs: 5 * 60_000 },
  );

  services.jobs.register(
    "empty-trash",
    async (_payload, run) => {
      const { deleted, held } = await emptyTrash(services, { signal: run.signal });
      if (deleted > 0 || held > 0)
        services.logger.info("The trash was emptied.", { deleted, held });
    },
    { timeoutMs: 30 * 60_000 },
  );

  services.jobs.schedule("queue-syncs", 60_000, () => queueDueSyncs(services));
  services.jobs.schedule("queue-question-reads", 5 * 60_000, () => queueDueReads(services));
  // Each server, on the folder it has: copies no run reads any more, and those of sources gone.
  services.jobs.schedule("tidy-uploads", 60_000, () => tidyUploads(services));
  services.jobs.schedule("tidy-copies", 5 * 60_000, () => tidyCopies(services));
  services.jobs.schedule("queue-prune", 60 * 60_000, async () => {
    await services.jobs.enqueue(services.db, { kind: "prune", dedupeKey: "prune", maxAttempts: 1 });
  });
  services.jobs.schedule("queue-empty-trash", 60 * 60_000, async () => {
    await services.jobs.enqueue(services.db, {
      kind: "empty-trash",
      dedupeKey: "empty-trash",
      maxAttempts: 1,
    });
  });
}
