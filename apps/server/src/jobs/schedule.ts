import { and, inArray, lt, sql } from "drizzle-orm";
import { queueDueSyncs, SYNC_JOB_TIMEOUT_MS, syncDatasource } from "../datasources/sync.ts";
import { recentViews, sharedExecutions, signInTransactions } from "../db/schema.ts";
import { pruneLinks } from "../identity/links.ts";
import { pruneRateLimits } from "../identity/rate-limit.ts";
import { pruneSessions } from "../identity/sessions.ts";
import { pruneStoredResults } from "../pipeline/store.ts";
import type { Services } from "../services.ts";
import { pruneJobs } from "./queue.ts";

/**
 * The kinds of background work and when they are queued:
 *
 * Each has a deadline, past which its signal aborts (see `queue.ts`).
 *
 * | Job | Does | Queued |
 * | --- | --- | --- |
 * | `sync` | Introspects one data source | After it is added or its connection changes; then every `syncIntervalMinutes` |
 * | `profile` | Samples each field of one data source for its fingerprint (`pipeline/profile.ts`) | After each sync that succeeds |
 * | `prune` | Deletes expired sessions, links, counters, sign-in attempts, old jobs, recent items, stored results past their time or the bound, and claims of statements ended an hour ago | Hourly |
 */
export function registerJobs(services: Services): void {
  services.jobs.register(
    "sync",
    async (payload, run) => {
      const id = payload.datasourceId;
      if (typeof id !== "string") throw new Error("A sync job needs a datasourceId.");
      await syncDatasource(services, id, { signal: run.signal });
    },
    { timeoutMs: SYNC_JOB_TIMEOUT_MS },
  );

  services.jobs.register(
    "prune",
    async () => {
      const now = services.clock.now();
      await pruneSessions(services);
      await pruneLinks(services);
      await pruneRateLimits(services);
      await pruneJobs(services.db, now);
      await services.db.delete(signInTransactions).where(lt(signInTransactions.expiresAt, now));
      await services.db
        .delete(recentViews)
        .where(lt(recentViews.viewedAt, new Date(now.getTime() - 90 * 24 * 60 * 60_000)));
      await pruneStoredResults(services.db, services.pipeline.limits.sharedCacheBytes, now);
      await services.db
        .delete(sharedExecutions)
        .where(
          and(
            inArray(sharedExecutions.status, ["done", "failed"]),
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

  services.jobs.schedule("queue-syncs", 60_000, () => queueDueSyncs(services));
  services.jobs.schedule("queue-prune", 60 * 60_000, async () => {
    await services.jobs.enqueue(services.db, { kind: "prune", dedupeKey: "prune", maxAttempts: 1 });
  });
}
