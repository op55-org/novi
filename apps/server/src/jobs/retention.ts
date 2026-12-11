import { sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { type Database, rowsOf } from "../db/database.ts";
import { auditEvents, queryExecutions } from "../db/schema.ts";
import { readInstanceSettings } from "../services/settings.ts";

/**
 * How long the record of each run (`query_executions`) and the audit trail
 * (`audit_events`) are kept: an administrator's settings, in days, or all
 * of it (`runsKeptDays`, `auditKeptDays`). The hourly prune removes what is
 * older, oldest first, a statement of at most `RETENTION_BATCH` rows at a
 * time, each found through the index on its time and each its own
 * transaction, so no lock is held for long and a run being recorded never
 * waits for a sweep. A row another sweep has taken is skipped, not waited
 * for: two servers sweeping at once each remove different rows.
 */

/** Rows removed by one statement. */
export const RETENTION_BATCH = 1000;
/** Statements one sweep runs for one table at most; the next sweep takes what is left. */
const RETENTION_BATCHES = 200;

/** Where a kept record's rows and their time are. */
interface Kept {
  table: PgTable;
  id: PgColumn;
  at: PgColumn;
}

const RUNS: Kept = {
  table: queryExecutions,
  id: queryExecutions.id,
  at: queryExecutions.startedAt,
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
  const settings = await readInstanceSettings(db);
  return {
    runs: await sweep(db, RUNS, cutoff(now, settings.runsKeptDays), bounds),
    audit: await sweep(db, AUDIT, cutoff(now, settings.auditKeptDays), bounds),
  };
}

/** The instant before which rows go, or null to keep all of them. */
function cutoff(now: Date, days: number | null): Date | null {
  return days === null ? null : new Date(now.getTime() - days * 24 * 60 * 60_000);
}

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
    const [row] = rowsOf(
      await db.execute(sql`
        with gone as (
          delete from ${kept.table}
          where ${kept.id} in (
            select ${kept.id} from ${kept.table}
            where ${kept.at} < ${before.toISOString()}::timestamptz
            order by ${kept.at}
            limit ${batch}
            for update skip locked
          )
          returning 1
        )
        select count(*)::int as n from gone`),
    );
    const gone = Number(row?.n ?? 0);
    removed += gone;
    if (gone < batch) break;
  }
  return removed;
}
