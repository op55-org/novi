import { type SQL, sql } from "drizzle-orm";
import type { ContentKind } from "../access/checker.ts";
import { deleteOutlived } from "../content/deletion.ts";
import { rowsOf } from "../db/database.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";
import type { SweepBounds } from "./retention.ts";

/**
 * The trash emptying itself: what was put there longer ago than the
 * settings say (`trashKeptDays`; nothing while they say nothing) is deleted
 * for good, oldest first, as a person's own deletion of it would be and
 * with everything that takes (`content/deletion.ts`).
 *
 * Each thing is deleted in a transaction of its own, which decides again
 * that it is still there and still that old. So a sweep that stops midway
 * leaves whole things, deleted or not, and the next takes what is left; two
 * servers sweeping at once each find what the other deleted gone; and one
 * restored while the sweep runs stays. What something else still needs is
 * passed over, and taken by the first sweep after nothing does.
 *
 * Only what is listed in the trash is taken by its own age: a question a
 * dashboard no longer shows is kept for the dashboard's history, and what a
 * collection there holds goes with the collection.
 */

/** Things read at a time. */
export const TRASH_BATCH = 100;
/** Batches one sweep reads at most; the next sweep takes what is left. */
const TRASH_BATCHES = 50;

/** Things one sweep may fail to delete before it gives up. */
const FAILURES = 10;

/** What a sweep did. */
export interface EmptiedTrash {
  deleted: number;
  /** Things old enough that something else still needs. */
  held: number;
}

/** Deletes what has outlived its time in the trash, as of the server's clock. */
export async function emptyTrash(
  services: Services,
  bounds: SweepBounds = {},
): Promise<EmptiedTrash> {
  const { trashKeptDays } = await readInstanceSettings(services.db);
  if (trashKeptDays === null) return { deleted: 0, held: 0 };
  const before = new Date(services.clock.now().getTime() - trashKeptDays * 24 * 60 * 60_000);
  const size = bounds.batch ?? TRASH_BATCH;
  let left = bounds.batches ?? TRASH_BATCHES;
  let deleted = 0;
  let failed = 0;
  for (;;) {
    // One pass over what is old enough. What it could not delete may be free once the pass is
    // done (a question another in the trash was built on), so passes go on while they help.
    const pass: EmptiedTrash = { deleted: 0, held: 0 };
    let after: { at: string; id: string } | null = null;
    let whole = false;
    while (left > 0 && !bounds.signal?.aborted) {
      left--;
      // An administrator who says otherwise meanwhile is heard: the next sweep goes by the new days.
      const now = await readInstanceSettings(services.db);
      if (now.trashKeptDays !== trashKeptDays) break;
      const batch: Outlived[] = await outlived(services, before, after, size);
      for (const each of batch) {
        if (bounds.signal?.aborted) break;
        try {
          const outcome = await deleteOutlived(services, each.kind, each.id, before);
          if (outcome !== "kept") pass[outcome]++;
        } catch (error) {
          // One thing that cannot be deleted keeps nothing behind it from going; a database that
          // answers nothing ends the sweep.
          if (++failed > FAILURES) throw error;
          services.logger.warn(
            "Something in the trash could not be deleted; the next sweep tries.",
            {
              kind: each.kind,
              id: each.id,
              error,
            },
          );
        }
      }
      const last = batch.at(-1);
      if (last === undefined || batch.length < size) {
        whole = true;
        break;
      }
      after = { at: last.at, id: last.id };
    }
    deleted += pass.deleted;
    if (!whole || pass.deleted === 0 || pass.held === 0) return { deleted, held: pass.held };
  }
}

interface Outlived {
  kind: ContentKind;
  id: string;
  /** When it was put in the trash, as the database writes it: to the microsecond. */
  at: string;
}

/** The next things in the trash since before `before`, oldest first, each kind by its own index. */
async function outlived(
  services: Pick<Services, "db">,
  before: Date,
  after: { at: string; id: string } | null,
  size: number,
): Promise<Outlived[]> {
  const beyond =
    after === null
      ? sql`true`
      : sql`(archived_at, id) > (${after.at}::timestamptz, ${after.id}::uuid)`;
  const of = (kind: ContentKind, table: SQL, only: SQL) => sql`(
    select ${kind}::text as kind, id, archived_at from ${table}
    where archived_at is not null and archived_at < ${before.toISOString()}::timestamptz
      and ${only} and ${beyond}
    order by archived_at, id limit ${size})`;
  const rows = rowsOf(
    await services.db.execute(sql`
      select kind, id::text as id, archived_at::text as at from (
        ${of("collection", sql`collections`, sql`true`)}
        union all ${of("dashboard", sql`dashboards`, sql`true`)}
        union all ${of("question", sql`questions`, sql`collection_id is not null`)}
      ) t
      order by archived_at, t.id limit ${size}`),
  );
  return rows.map((row) => ({
    kind: row.kind as ContentKind,
    id: String(row.id),
    at: String(row.at),
  }));
}
