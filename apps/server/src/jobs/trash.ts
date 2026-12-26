import { type SQL, sql } from "drizzle-orm";
import type { ContentKind } from "../access/checker.ts";
import { deleteOutlived, outlivedBefore } from "../content/deletion.ts";
import { rowsOf } from "../db/database.ts";
import {
  readInstanceSettings,
  readTrashPlace,
  type TrashPlace,
  writeTrashPlace,
} from "../services/settings.ts";
import type { Services } from "../services.ts";
import type { SweepBounds } from "./retention.ts";

/**
 * The trash emptying itself: what was put there longer ago than the
 * settings say (`trashKeptDays`; nothing while they say nothing) is deleted
 * for good, oldest first, as a person's own deletion of it would be and
 * with everything that takes (`content/deletion.ts`).
 *
 * Each thing is deleted in a transaction of its own, which decides again
 * that it is still there and still older than the settings say then. So an
 * administrator who changes them is heard at once, a sweep that stops midway
 * leaves whole things, deleted or not, and the next takes what is left; two
 * servers sweeping at once each find what the other deleted gone; and one
 * restored while the sweep runs stays. What something else still needs is
 * passed over, and taken by the first sweep to come by after nothing does.
 *
 * A sweep is bounded, so how far it came is kept, and the next goes on from
 * there: however much is held, what lies behind it has its turn.
 *
 * Only what is listed in the trash is taken by its own age: a question a
 * dashboard no longer shows is kept for the dashboard's history, and what a
 * collection there holds goes with the collection.
 */

/** Things read at a time. */
export const TRASH_BATCH = 100;
/** Batches one sweep reads at most; the next sweep goes on from there. */
const TRASH_BATCHES = 50;

/** Things one sweep may fail to delete before it gives up. */
const FAILURES = 10;

/** What a sweep did. */
export interface EmptiedTrash {
  deleted: number;
  /** Things old enough that something else still needs. */
  held: number;
}

/**
 * Deletes what has outlived its time in the trash, as of the server's
 * clock: from where the last sweep stopped to the newest that is old
 * enough, then from the oldest on, for as long as its bounds let it.
 */
export async function emptyTrash(
  services: Services,
  bounds: SweepBounds = {},
): Promise<EmptiedTrash> {
  const { db, clock, logger } = services;
  const size = bounds.batch ?? TRASH_BATCH;
  const held = new Set<string>();
  let deleted = 0;
  let failed = 0;
  let place = await readTrashPlace(db);
  // The pass under way: whether it began with the oldest, and what came of it.
  let whole = place === null;
  let pass = { deleted: 0, held: 0 };
  for (let left = bounds.batches ?? TRASH_BATCHES; left > 0; left--) {
    if (bounds.signal?.aborted) break;
    const { trashKeptDays } = await readInstanceSettings(db);
    if (trashKeptDays === null) break;
    const batch = await outlived(services, outlivedBefore(services, trashKeptDays), place, size);
    for (const { kind, id, at } of batch) {
      if (bounds.signal?.aborted) break;
      try {
        const outcome = await deleteOutlived(services, kind, id);
        if (outcome === "off") return { deleted, held: held.size };
        if (outcome === "deleted") {
          deleted++;
          pass.deleted++;
          held.delete(id);
          continue;
        }
        if (outcome === "held") {
          pass.held++;
          held.add(id);
        }
        place = { at, id };
      } catch (error) {
        place = { at, id };
        // One thing that cannot be deleted keeps nothing behind it from going; a database that
        // answers nothing ends the sweep.
        if (++failed > FAILURES) {
          await writeTrashPlace(db, place, clock.now());
          throw error;
        }
        logger.warn("Something in the trash could not be deleted; the next sweep tries.", {
          kind,
          id,
          error,
        });
      }
    }
    const through = batch.length < size && !bounds.signal?.aborted;
    if (through) place = null;
    await writeTrashPlace(db, place, clock.now());
    if (!through) continue;
    // What could not be deleted may be free once the pass is done (a question another in the
    // trash was built on), so whole passes go on while they help.
    if (whole && (pass.deleted === 0 || pass.held === 0)) break;
    whole = true;
    pass = { deleted: 0, held: 0 };
  }
  return { deleted, held: held.size };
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
  after: TrashPlace | null,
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
