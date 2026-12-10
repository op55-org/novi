import { type SQL, sql } from "drizzle-orm";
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
 * same thing follows, oldest first, in batches. What it reads is what it
 * may remove (`revisions.superseded`, which the save of the next snapshot
 * sets), from where the batch before ended, so a sweep's cost follows what
 * it removes, never the snapshots of things unchanged for years. It never
 * removes a question's snapshot that a dashboard's snapshot still there
 * names (by id and revision): that one goes once the dashboard's has.
 * Answers how many it removed and how many it read.
 */
export async function pruneOldHistory(
  db: Database,
  now: Date,
): Promise<{ removed: number; read: number }> {
  const before = new Date(now.getTime() - HISTORY_DAYS * 24 * 60 * 60_000);
  let removed = 0;
  let read = 0;
  let after: { at: string; id: string } | null = null;
  for (let batch = 0; batch < AGE_BATCHES; batch++) {
    const beyond: SQL =
      after === null
        ? sql`true`
        : sql`(r.created_at, r.id) > (${after.at}::timestamptz, ${after.id}::uuid)`;
    const [row] = rowsOf(
      await db.execute(sql`
        with candidates as (
          select r.id, r.created_at,
            r.entity_type = 'question' and exists (
              select 1 from revisions d
              where d.entity_type = 'dashboard'
                and d.entity_id = (case when r.snapshot->>'dashboardId' ~ ${UUID}
                  then (r.snapshot->>'dashboardId')::uuid end)
                and d.snapshot->'questions' @> jsonb_build_array(
                  jsonb_build_object('id', r.entity_id::text, 'revision', r.revision))
            ) as named
          from revisions r
          where r.superseded and r.created_at < ${before} and ${beyond}
          order by r.created_at, r.id
          limit ${AGE_BATCH}
        ),
        gone as (
          delete from revisions where id in (select id from candidates where not named)
          returning id
        ),
        last as (select created_at, id from candidates order by created_at desc, id desc limit 1)
        select (select count(*) from candidates)::int as read,
          (select count(*) from gone)::int as removed,
          (select created_at from last)::text as last_at,
          (select id from last)::text as last_id`),
    );
    const readNow = Number(row?.read ?? 0);
    read += readNow;
    removed += Number(row?.removed ?? 0);
    if (readNow < AGE_BATCH || row?.last_at == null) break;
    after = { at: String(row.last_at), id: String(row.last_id) };
  }
  return { removed, read };
}

/** A uuid's text, as a pattern a snapshot's id is checked against before it is cast. */
const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
