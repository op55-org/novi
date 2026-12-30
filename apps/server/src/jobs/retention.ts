import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import { getTableName, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { type Database, rowsOf } from "../db/database.ts";
import {
  auditEvents,
  jobs,
  queryExecutionInputs,
  queryExecutions,
  recentViews,
  revisions,
} from "../db/schema.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";

/**
 * How long the record of each run (`query_executions`) and the audit trail
 * (`audit_events`) are kept: an administrator's settings, in days, or all
 * of it (`runsKeptDays`, `auditKeptDays`). The hourly prune removes what is
 * older, oldest first, a statement of at most `RETENTION_BATCH` rows at a
 * time, each found through the index on its time and each its own
 * transaction, so no lock is held for long and a run being recorded never
 * waits for a sweep. A row another sweep has taken is skipped, not waited
 * for: two servers sweeping at once each remove different rows. After each
 * statement a sweep stands back for as long as that took: an embedded
 * database runs one at a time, and a request of several would wait for a
 * thousand rows at each of its own.
 *
 * Of the runs, those that sampled a data source's values and went well are
 * most of all there are, one or more for each table at each sync, and nobody
 * asked for them: they go after `SAMPLED_KEPT_DAYS`, unless all of it is kept.
 */

const SAMPLED_KEPT_DAYS = 7;

/** Rows removed by one statement. */
const RETENTION_BATCH = 1000;
/** Statements one sweep runs for one table at most; the next sweep takes what is left. */
const RETENTION_BATCHES = 200;

/** Where a kept record's rows and their time are. */
interface Kept {
  table: PgTable;
  id: PgColumn;
  at: PgColumn;
  /** Which of its rows, in the words of the index on their time; all of them where absent. */
  only?: SQL;
}

const RUNS: Kept = {
  table: queryExecutions,
  id: queryExecutions.id,
  at: queryExecutions.startedAt,
};
const SAMPLED: Kept = {
  ...RUNS,
  only: sql`${queryExecutions.context} = 'profile' and ${queryExecutions.errorCode} is null`,
};
const AUDIT: Kept = { table: auditEvents, id: auditEvents.id, at: auditEvents.at };

/** How a sweep may be bounded beyond its defaults (tests make them small). */
export interface SweepBounds {
  /** Rows one statement removes at most. */
  batch?: number;
  /** Statements one table's sweep runs at most. */
  batches?: number;
  /** Ends the sweep between two statements. */
  signal?: AbortSignal;
}

/**
 * Removes runs' records and audit events older than the settings keep, as
 * of `now`. Answers how many of each it removed.
 */
export async function pruneKeptRecords(
  db: Database,
  now: Date,
  bounds: SweepBounds = {},
): Promise<{ runs: number; audit: number }> {
  const { runsKeptDays, auditKeptDays } = await readInstanceSettings(db);
  const sampledKeptDays = runsKeptDays === null ? null : SAMPLED_KEPT_DAYS;
  const sampled = await sweep(db, SAMPLED, cutoff(now, sampledKeptDays), bounds);
  return {
    runs: sampled + (await sweep(db, RUNS, cutoff(now, runsKeptDays), bounds)),
    audit: await sweep(db, AUDIT, cutoff(now, auditKeptDays), bounds),
  };
}

/** The instant before which rows go, or null to keep all of them. */
function cutoff(now: Date, days: number | null): Date | null {
  return days === null ? null : new Date(now.getTime() - days * 24 * 60 * 60_000);
}

/**
 * What goes is asked for as an array: joined with it, PostgreSQL reads the
 * whole table where it takes that for quicker than a thousand rows by id.
 */
async function sweep(
  db: Database,
  kept: Kept,
  before: Date | null,
  bounds: SweepBounds,
): Promise<number> {
  if (before === null) return 0;
  const batch = bounds.batch ?? RETENTION_BATCH;
  const batches = bounds.batches ?? RETENTION_BATCHES;
  let removed = 0;
  for (let round = 0; round < batches && !bounds.signal?.aborted; round++) {
    const began = performance.now();
    const [row] = rowsOf(
      await db.execute(sql`
        with gone as (
          delete from ${kept.table}
          where ${kept.id} = any(array(
            select ${kept.id} from ${kept.table}
            where ${kept.only ?? sql`true`} and ${kept.at} < ${before.toISOString()}::timestamptz
            order by ${kept.at}
            limit ${batch}
            for update skip locked
          ))
          returning 1
        )
        select count(*)::int as n from gone`),
    );
    const gone = Number(row?.n ?? 0);
    removed += gone;
    if (gone < batch) break;
    // A stop ends the pause, and the loop with it.
    await pause(performance.now() - began, undefined, { signal: bounds.signal }).catch(() => {});
  }
  return removed;
}

/** The tables whose files would grow for as long as Novi runs: what is deleted from them, or written anew, all day. */
const GROWING = [queryExecutions, queryExecutionInputs, auditEvents, jobs, recentViews, revisions];

/**
 * Has the embedded database write new rows where deleted ones were. A
 * PostgreSQL server does so by itself; PGlite never does, and its files
 * would grow by all that is ever written.
 *
 * The whole server stands still for a table at a time. Between two of them
 * other requests can ask the database, and a stop ends this; one that comes
 * once a table's vacuum is asked for waits for that. A table that fails is
 * tried again an hour later, with what was deleted since.
 */
export async function reuseRoom(
  { db, logger }: Pick<Services, "db" | "logger">,
  signal: AbortSignal,
): Promise<void> {
  for (const table of GROWING) {
    await nextTurn();
    if (signal.aborted) return;
    try {
      await db.execute(sql`vacuum ${table}`);
    } catch (error) {
      logger.warn("The room of deleted rows could not be used again; it is tried in an hour.", {
        table: getTableName(table),
        error,
      });
    }
  }
}
