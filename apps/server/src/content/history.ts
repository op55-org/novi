import { sql } from "drizzle-orm";
import { type Database, type Executor, rowsOf } from "../db/database.ts";
import type { Services } from "../services.ts";

/**
 * How much history a question or dashboard keeps: its last
 * `HISTORY_REVISIONS` snapshots, and none older than `HISTORY_DAYS` but the
 * last, which is always kept (a change of place copies it). Pruning is
 * done off the path of a save: a save past the count queues a job for that
 * one thing (`history`), and the hourly prune removes what has grown old.
 */

/** The most snapshots one thing keeps. */
export const HISTORY_REVISIONS = 100;
/** How many days a snapshot is kept when a newer one exists. */
export const HISTORY_DAYS = 365;
/** Old snapshots removed per statement, so one sweep never holds much at once. */
const AGE_BATCH = 1000;
/** Statements one sweep runs at most; the next sweep takes what is left. */
const AGE_BATCHES = 50;

export type HistoryKind = "question" | "dashboard";

/** The job a save queues when the thing it saved may hold more than its count. */
export const HISTORY_JOB = "history";

/**
 * Queues the pruning of one thing's history once its revision passes the
 * count: at most one such job waits for a thing at a time.
 */
export async function queueHistoryPrune(
  services: Pick<Services, "jobs">,
  executor: Executor,
  entityType: HistoryKind,
  entityId: string,
  revision: number,
): Promise<void> {
  if (revision <= HISTORY_REVISIONS) return;
  await services.jobs.enqueue(executor, {
    kind: HISTORY_JOB,
    payload: { entityType, entityId },
    dedupeKey: `${HISTORY_JOB}:${entityType}:${entityId}`,
    maxAttempts: 3,
  });
}

/**
 * Removes one thing's snapshots beyond its last `HISTORY_REVISIONS`.
 * Revisions are numbered without gaps, so they are found by number on the
 * table's unique key. Answers how many were removed.
 */
export async function pruneHistoryOf(
  db: Database,
  entityType: HistoryKind,
  entityId: string,
): Promise<number> {
  const result = await db.execute(sql`
    delete from revisions
    where entity_type = ${entityType} and entity_id = ${entityId}::uuid
      and revision <= (
        select max(revision) from revisions
        where entity_type = ${entityType} and entity_id = ${entityId}::uuid
      ) - ${HISTORY_REVISIONS}::int
    returning id`);
  return rowsOf(result).length;
}

/**
 * Removes snapshots older than `HISTORY_DAYS` that a newer snapshot of the
 * same thing follows, oldest first, in batches. Answers how many were
 * removed.
 */
export async function pruneOldHistory(db: Database, now: Date): Promise<number> {
  const before = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60_000);
  let removed = 0;
  for (let batch = 0; batch < AGE_BATCHES; batch++) {
    const result = await db.execute(sql`
      delete from revisions
      where id in (
        select r.id from revisions r
        where r.created_at < ${before}
          and exists (
            select 1 from revisions n
            where n.entity_type = r.entity_type and n.entity_id = r.entity_id
              and n.revision > r.revision
          )
        order by r.created_at
        limit ${AGE_BATCH}
      )
      returning id`);
    const count = rowsOf(result).length;
    removed += count;
    if (count < AGE_BATCH) break;
  }
  return removed;
}
