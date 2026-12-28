import { randomBytes } from "node:crypto";
import {
  mkdir,
  open as openFile,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  errorWithoutSecrets,
  isOtherWorkingCopy,
  type PassEnd,
  readDeclaration,
  roundSettings,
  runPass,
  type ServiceTrace,
  type SyncedKind,
  secretsOf,
  WorkingCopy,
  watchService,
} from "@novi/connectors";
import {
  type CopyState,
  canonicalJson,
  DEFAULT_COPY_LIMIT_GB,
  type FormValue,
  isNoviError,
  type Json,
  NoviError,
  type SyncProgress,
} from "@novi/core";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { inIds, inTexts } from "../db/arrays.ts";
import { type Executor, RELEASE, rowsOf } from "../db/database.ts";
import { interval } from "../db/now.ts";
import { dataSources, jobs, servers, syncedCopies } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { JOB_LEASE_MS, WouldRepeat } from "../jobs/queue.ts";
import type { Services } from "../services.ts";
import { copyInputs, failFiles, publishFiles, reportFileRows } from "../uploads/copy.ts";
import { copyFolder, datasourceSecret } from "./connections.ts";
import { engineWarning } from "./engine-hosts.ts";
import { advanceMetadataGeneration } from "./metadata.ts";
import { MAX_UNENDED_PASSES, SYNC_JOB_TIMEOUT_MS, SYNC_ROUND_MS, type SyncHold } from "./sync.ts";
import { claimSyncFolder, copyNotFound, installationId, ownsSyncFolder } from "./sync-folder.ts";

/**
 * The copy of a synced source: reading its service into a working copy and
 * publishing it, as the first step of the source's `sync` job (the second
 * reads the published copy's tables, as for any database).
 *
 * - **One sync at a time for a source**, all servers together: the job's
 *   key keeps one queued or running, and its lease passes it on when a
 *   server dies. A server that only stalled may wake and run on, so a sync
 *   also **holds a claim**: a token it writes on the copy's row when it
 *   begins (`claim`), and the condition of every write it makes there and
 *   to the source's sync state (`held`), what follows a publish included:
 *   the copy's tables are read under it (`syncCopy`'s `afterPublish`), and it is
 *   let go after. A sync that lost its claim to another writes nothing,
 *   publishes nothing, and reads no tables.
 * - **The job decides, not only the claim.** When a job's lease runs out the
 *   queue gives it to another run, which takes the claim a moment later. In
 *   between, the sync before still holds the claim, so taking a claim,
 *   publishing, saying how a pass ended, and clearing a stop also ask, in
 *   the same transaction and holding the job's row, whether the job is
 *   still this run's (`heldWithJob`). One whose job is not lets its claim
 *   go (`letGo`), and the run that has the job obeys the stop: one job
 *   publishes once, and a stop asked of it is never lost.
 * - **Who may write the copy's row and its files.** Every write to the row
 *   is made holding it, conditional on what its writer read there: a sync's
 *   on its claim, an administrator's (stop, start over) and tidying's on the
 *   row as they read it under the hold. A file is removed only by a
 *   decision made holding the row (`tidyCopies`), never from rows read
 *   before its folder was listed.
 * - **A working copy belongs to one claim**: its file is named for the
 *   claim (`work-<claim>.duckdb`), so two syncs never write one file. A sync
 *   goes on with the working copy of the one before only if that one let
 *   its claim go (it ended, and closed the file first): it renames the file
 *   to its own name in the transaction that takes the claim. A working copy
 *   whose sync never let go (its server died or stalled, and may still be
 *   writing it) is never touched; the new sync begins its own from the
 *   published copy, and the abandoned file is removed by `tidyCopies` once
 *   its claim is not the row's and it has not changed for a while.
 * - **A published copy is never written.** Publishing renames the working
 *   copy to a new name and writes its declaration beside it while the
 *   copy's row is held, after checking the claim and the sync's signal, and
 *   only then names it in the row; nothing opens a published copy but to
 *   read. When the publishing transaction throws, the row decides: one that
 *   names the new file was published (the COMMIT was made, its answer lost);
 *   one that does not gets its file back under its working name; one that
 *   cannot be read is left, and the next sync to take the claim begins from
 *   the row as it is. Every state a crash leaves is one the next sync takes
 *   on: the working file there or renamed, its declaration written or not,
 *   the row not naming them (a new working copy is begun, the files no row
 *   names are tidied), or the row naming both (published).
 * - **Passes.** A pass reads for at most `COPY_PASS_MS`, and the next, queued
 *   within a minute, goes on from the last batch written. A sync the server
 *   stopped goes on the same way. One an administrator stopped goes on with
 *   the next sync. One the service asked to wait goes on once the wait is
 *   over (`wait_until`, at most a day away).
 * - **A stop holds until the copy is published.** Whether an administrator
 *   asked is looked for every second, while the finished copy is closed and
 *   copied over too, and once more by the publishing transaction, which
 *   holds the row the stop is written in. A sync stopped once its copy was
 *   closed publishes nothing, and the next begins again from the copy
 *   before (`stopFinished`).
 * - **A pass that stops its server is not handed on and on.** Taking the
 *   claim counts a pass begun (`unended_passes`); recording how it ended,
 *   or letting the claim go after what follows a publish, counts none. A
 *   pass that finds `MAX_UNENDED_PASSES` before it (passes whose server
 *   died or stalled, one after another, as the queue handed the job on when
 *   each lease ran out on the database's clock) runs nothing: it ends the
 *   round in words (`stoppedServers`), and the source is read again only
 *   when an administrator asks (`syncAgain`, "Sync now"; or starts it over).
 * - **A round ends unfinished** (status `unfinished`) when it began more
 *   than `SYNC_ROUND_MS` ago by the application database's clock, or a
 *   pass wrote nothing: its working copy is discarded, questions read the
 *   copy before, and the next sync begins again from that copy, as the
 *   metadata sync does.
 * - **A working copy is bounded**: by the source's largest copy
 *   (`copy_limit_gb`, `DEFAULT_COPY_LIMIT_GB`) and by the disk's free space
 *   (`MIN_FREE_BYTES`, `MIN_FREE_SHARE`), checked between batches; past
 *   either the sync fails saying so, and its working copy is discarded.
 *   The size is checked again once it is closed, which can grow it, and as
 *   it is published.
 * - **The copy's data is as old as its round's first pass** (`as_of`): the
 *   earliest moment anything in it was read.
 * - **A copy is published whole**: in one transaction, it becomes the
 *   generation questions read and the source's metadata generation rises,
 *   so no result kept from the copy before is served as this one's. Pools
 *   open on the new copy at their next lease; runs in flight finish on the
 *   copy they began on.
 * - **The copy starts over** when what its data depends on changes (the
 *   kind's `scope`: another organization, other projects), when its
 *   declaration is one this release cannot build on (damaged, or of an
 *   older release, said in the sync's record), and when an administrator
 *   asks (`startCopyOver`), whatever state the copy is in. Not when a token
 *   is replaced. A copy made of uploaded files is made again from them when
 *   its file cannot be opened or is another copy's, when it is too large
 *   for its limits with rows kept from the copy before, and when an administrator syncs it now
 *   (`readFilesAgain`): any other sync reads only what its kind says was
 *   added (`SyncedKind.addsTo`).
 * - **A round goes on only with what it was begun with**: the source's
 *   settings and secrets but those its kind declares as reading alike
 *   (`SyncedKind.readsAlike`), kept with the working copy as a keyed digest
 *   (`working.settings`, under the server's secret key). A pass begun with
 *   any other (another sign-in, a replaced secret, another setting) ends
 *   the round: its working copy goes, questions read the published copy,
 *   and the round begins again from it, so no copy holds what two sign-ins
 *   read.
 * - **Every server must see the same folder** (`NOVI_SYNC_DIR`), and the
 *   folder belongs to one installation (`sync-folder.ts`). A sync that
 *   cannot find the published copy it would build on refuses, saying so,
 *   rather than reading the whole service again on each server.
 * - **Working copies may be written on each server's own disk**
 *   (`NOVI_SYNC_WORK_DIR`, `workPlace`), where the shared folder is a
 *   network file system, over which DuckDB advises against writing a
 *   database. Then a finished working copy, its file closed, is copied into
 *   the shared folder under its own name, flushed and closed (`carryOver`),
 *   and published from there as any other. A round goes on only on the
 *   server that has its working copy, so the others leave the job to it
 *   when they claim jobs (`maySync`): for the time one pass may take, or a
 *   job's lease from when it was last seen up (it may only be paused).
 *   After that the next sync begins the round again from the published copy,
 *   and says so in the log and in the sync's note; the round keeps its age,
 *   so servers that keep taking it from each other end it as any other
 *   that is a day old. Finishing a large copy and copying it over takes
 *   minutes, and a finished copy that was not published cannot be gone on
 *   with, so a pass that read the last of the service late leaves both to
 *   the next one, which has its whole time for them.
 * - **Every failure after a sync begins is recorded** (`fail`), with the
 *   form's secrets taken out of its words.
 * - Copies no longer published are removed once no run can still be
 *   reading them (`tidyCopies`): counted from the publication that replaced
 *   them, on the application database's clock. A source's folder goes with
 *   the source.
 *
 * How a pass ends, and what the job queue does then (`jobs/queue.ts`):
 *
 * | The pass | The source's status | The job | The next pass |
 * | --- | --- | --- | --- |
 * | Published | `ok` | Done | At the source's interval |
 * | Read for its time, or its server stopping | `incomplete` | Done | Queued within a minute (`queueDueSyncs`) |
 * | Stopped by an administrator | `incomplete` | Done | At the interval |
 * | Asked by the service to wait | `incomplete` | Done | Once the wait is over |
 * | Its round a day old, or a pass that read nothing | `unfinished` | Done | At the interval, from the copy before |
 * | A failure the next pass would meet again (`discardWorking`: a value its column cannot hold, the copy's largest size, a full disk, a statement of the store's own refused) | `failed`, its working copy discarded | Failed, not tried again (`WouldRepeat`) | At the interval, or when an administrator asks |
 * | Any other failure (the service unreachable or refusing, a copy this server cannot see) | `failed`, its working copy kept | Tried again after 30 s and 2 minutes, then failed | At the interval |
 * | Its server died or stalled | Still `running`: nothing was recorded | Queued again when its lease runs out | Takes the claim from it, and runs once more |
 * | A pass after `MAX_UNENDED_PASSES` that left no outcome | `failed`, its working copy let go | Done | When an administrator asks |
 * | Its claim taken by another sync | Nothing recorded | Done | The sync that took it |
 * | Its job given to another run, its claim not yet taken | `incomplete`, its claim let go | The other run's | The other run |
 * | Its working copy is on another server's own disk | As it was | Left queued by the others (`maySync`) | On that server; on any once the wait is over |
 */

/** How long one pass of a copy's sync reads before it stops and leaves the rest to the next. */
export const COPY_PASS_MS = 10 * 60_000;

/** How often a pass writes where it has got and looks whether it was asked to stop. */
const PROGRESS_EVERY_MS = 1_000;

/**
 * The disk a sync writes to is nearly full when less than this is free, or
 * less than `MIN_FREE_SHARE` of it: the sync stops before it fills the disk
 * the application database or the server's own files may share.
 */
export const MIN_FREE_BYTES = 2 * 1024 ** 3;
/** See `MIN_FREE_BYTES`. */
export const MIN_FREE_SHARE = 0.05;

/**
 * How long a copy no longer published is kept: the longest a run, a
 * download, or a sync may go on reading the copy it began on, and a minute.
 */
export function supersededKeepMs(services: Pick<Services, "pipeline">): number {
  const limits = services.pipeline.limits;
  return Math.max(limits.timeoutMs, limits.downloadTimeoutMs, SYNC_JOB_TIMEOUT_MS) + 60_000;
}

/** How a copy's sync ended: a new copy published, or not (stopped, waiting, out of time, lost). */
export type CopyOutcome = "published" | "unfinished";

const token = () => randomBytes(9).toString("hex");

/** A working copy's file, named for the claim that owns it. */
const workingFile = (claim: string) => `work-${claim}.duckdb`;

/** Whether two scopes are the same, whatever order their keys are in: `jsonb` keeps its own. */
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/** What DuckDB and Novi keep beside a copy's file, and the file itself. */
const companions = (base: string) => [base, `${base}.json`, `${base}.wal`, `${base}.tmp`];

/** Removes a copy's or working copy's file and what DuckDB and Novi keep beside it. */
async function removeCopy(folder: string, file: string): Promise<void> {
  await Promise.all(
    companions(join(folder, file)).map((path) => rm(path, { recursive: true, force: true })),
  );
}

/**
 * Renames a working copy (and its log and temporary folder) to another
 * name. Safe to run again: what was renamed already is left as it is.
 */
async function renameWorking(folder: string, from: string, to: string): Promise<void> {
  for (const suffix of ["", ".wal", ".tmp"]) {
    const source = join(folder, `${from}${suffix}`);
    const target = join(folder, `${to}${suffix}`);
    if (await exists(source)) await rename(source, target);
  }
}

/** Where a source's working copies are written. */
interface WorkPlace {
  folder: string;
  /** Whether it is the source's folder of copies, which every server sees. */
  shared: boolean;
}

/**
 * Where a source's working copies are written: its folder of copies, or its
 * folder on this server's own disk, under the installation's id, so two
 * installations given one folder never touch each other's files.
 */
async function workPlace(
  services: Pick<Services, "config" | "db">,
  datasourceId: string,
): Promise<WorkPlace> {
  const { syncDir, syncWorkDir } = services.config;
  if (syncWorkDir === null) return { folder: copyFolder(syncDir, datasourceId), shared: true };
  const own = join(syncWorkDir, await installationId(services.db));
  return { folder: copyFolder(own, datasourceId), shared: false };
}

/** The server a working copy written in `work` is named with: this one, where only it has the file. */
const serverOf = (services: Services, work: WorkPlace): string | undefined =>
  work.shared ? undefined : services.membership?.id;

/**
 * Which `sync` jobs this server may take, as a condition on their rows in
 * `jobs`, given the payloads of the syncs it is running; undefined where it
 * may take any.
 *
 * A server writes one copy at a time, for which a sync waits its turn
 * (`registerJobs`). While it runs one of a synced source, it leaves the
 * other synced sources' jobs alone, so that a copy that could only wait
 * takes no worker, and syncs of databases go on beside it.
 *
 * With working copies on each server's own disk, a round's next pass is its working copy's server's: another server
 * leaves the job alone, from when the pass before let the working copy go
 * and the job was queued, for as long as one pass may take (that server may
 * be busy with another job), and no longer, up or not. A server that is not
 * up may have been stopped or only paused past its lease in `servers`, and
 * nothing there tells which, so within that time its job is left for as
 * long as a stalled server keeps a job it runs, from when that server was
 * last seen (`showWorkingCopies`). All of it on the database's clock.
 */
export function maySync(
  services: Services,
  running: readonly Record<string, Json>[] = [],
): SQL | undefined {
  return and(oneCopy(services, running), ownWorkingCopy(services));
}

/**
 * That the job's source is not a synced one while a sync here is. It spares
 * a worker the wait and keeps no two copies apart: a source deleted while
 * its sync ends counts no more.
 */
function oneCopy(services: Services, running: readonly Record<string, Json>[]): SQL | undefined {
  const kinds = services.syncedKinds.list().map((kind) => kind.id);
  const ids = running.flatMap(({ datasourceId }) =>
    typeof datasourceId === "string" ? [datasourceId] : [],
  );
  if (kinds.length === 0 || ids.length === 0) return undefined;
  const synced = (id: SQL) => sql`exists (
    select 1 from ${dataSources} where ${id} and ${inTexts(dataSources.engine, kinds)}
  )`;
  const wanted = synced(sql`${dataSources.id} = (${jobs.payload} ->> 'datasourceId')::uuid`);
  return sql`not (${synced(inIds(dataSources.id, ids))} and ${wanted})`;
}

/** That the job's working copy is not on another server's own disk, or has waited for it long enough. */
function ownWorkingCopy(services: Services): SQL | undefined {
  const { membership } = services;
  if (services.config.syncWorkDir === null || membership === null) return undefined;
  const server = sql`${syncedCopies.working} ->> 'server'`;
  const leftAt = sql`(${syncedCopies.working} ->> 'leftAt')::timestamptz`;
  const seenAt = sql`(${syncedCopies.working} ->> 'seenAt')::timestamptz`;
  return sql`not exists (
    select 1 from ${syncedCopies}
    where ${syncedCopies.datasourceId} = (${jobs.payload} ->> 'datasourceId')::uuid
      and ${syncedCopies.claim} is null
      and ${server} <> ${membership.id}
      and now() < greatest(${jobs.createdAt}, ${leftAt}) + ${interval(SYNC_JOB_TIMEOUT_MS)}
      and (
        now() < greatest(${leftAt}, ${seenAt}) + ${interval(JOB_LEASE_MS)}
        or exists (
          select 1 from ${servers} where ${servers.id} = ${server} and ${servers.expiresAt} > now()
        )
      )
  )`;
}

/** How often a server says again that it is up, on the working copies only it has. */
const SEEN_EVERY_MS = 10_000;

/**
 * Says on each working copy only this server has, and has let go, that it
 * is up: what the servers that leave it the next pass count from once it is
 * not (`maySync`). Done after its heartbeats. One a sync is taking is left
 * to that sync, and waited for by no heartbeat's work.
 */
export async function showWorkingCopies(services: Services): Promise<void> {
  const { db, membership, config } = services;
  if (config.syncWorkDir === null || membership === null) return;
  const seenAt = sql`(${syncedCopies.working} ->> 'seenAt')::timestamptz`;
  await db.execute(sql`
    update ${syncedCopies}
    set working = jsonb_set(
      working, '{seenAt}',
      to_jsonb(to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
    )
    where ${syncedCopies.datasourceId} in (
      select ${syncedCopies.datasourceId} from ${syncedCopies}
      where ${syncedCopies.working} ->> 'server' = ${membership.id}
        and ${syncedCopies.claim} is null
        and (${seenAt} is null or ${seenAt} < now() - ${interval(SEEN_EVERY_MS)})
      for update skip locked
    )`);
}

/** The form's value of a source with its secrets opened. */
function configOf(
  services: Pick<Services, "secrets">,
  source: typeof dataSources.$inferSelect,
): FormValue {
  const config: FormValue = { ...source.settings };
  for (const [key, sealed] of Object.entries(source.secrets)) {
    config[key] = services.secrets.open(sealed, datasourceSecret(source.id, key));
  }
  return config;
}

/** The copy's row, made by the first sync. */
async function copyRow(executor: Executor, datasourceId: string, now: Date) {
  await executor
    .insert(syncedCopies)
    .values({
      datasourceId,
      marks: { version: 1, tables: {} },
      superseded: { version: 1, files: [] },
      updatedAt: now,
    })
    .onConflictDoNothing();
  const [row] = await executor
    .select()
    .from(syncedCopies)
    .where(eq(syncedCopies.datasourceId, datasourceId));
  if (!row) throw new NoviError("not-found", "There is no such data source.");
  return row;
}

/** The application database's clock as it is now, not as its transaction began. */
async function databaseNow(executor: Executor): Promise<Date> {
  const [row] = rowsOf(await executor.execute(sql`select clock_timestamp()::text as now`));
  return new Date(String(row?.now ?? ""));
}

/**
 * Runs `work` in a transaction that holds the copy's row while `claim` is
 * still its claim: every write a sync makes to the copy's row and to the
 * source's sync state goes through here, so a sync that lost its claim
 * writes nothing. Returns null when the claim is no longer held.
 */
async function held<T>(
  services: Pick<Services, "db">,
  datasourceId: string,
  claim: string,
  work: (tx: Executor, row: typeof syncedCopies.$inferSelect) => Promise<T>,
): Promise<T | null> {
  return transaction(services.db, async (tx) => {
    const [row] = await tx
      .select()
      .from(syncedCopies)
      .where(and(eq(syncedCopies.datasourceId, datasourceId), eq(syncedCopies.claim, claim)))
      .for("update");
    if (!row) return null;
    return work(tx, row);
  });
}

/**
 * As `held`, for what only the run that has the sync's job may write:
 * publishing, how the pass ended, and clearing an administrator's stop. The
 * job is held with the row, so it is given to no other run before this
 * commits. Returns null also when the job is another run's already, which
 * has yet to take the claim: then the pass lets its claim go (`letGo`), and
 * a stop asked of the job stays for the run that has it.
 */
const heldWithJob = <T>(
  run: Pick<Run, "services" | "datasourceId" | "claim" | "holdsJob">,
  work: (tx: Executor, row: typeof syncedCopies.$inferSelect) => Promise<T>,
): Promise<T | null> =>
  held(run.services, run.datasourceId, run.claim, async (tx, row) =>
    (await run.holdsJob(tx)) ? work(tx, row) : null,
  );

/** Clears an administrator's stop only if it was this job's, so a stop meant for another stays. */
const clearStopOf = (jobId: string) =>
  sql`case when ${syncedCopies.stopJobId} = ${jobId}::uuid then null else ${syncedCopies.stopJobId} end`;

type CopyRow = typeof syncedCopies.$inferSelect;
type Working = NonNullable<CopyRow["working"]>;

/** What a sync has, once it holds the claim. */
interface Taken {
  row: typeof syncedCopies.$inferSelect;
  /** The working copy it goes on with (renamed to its own name), or null to begin one. */
  working: Working | null;
  /** The application database's clock when it took the claim. */
  databaseNow: Date;
  /** Passes in a row before this one that left no outcome (`synced_copies.unended_passes`). */
  unended: number;
  /** The working copy of the round under way for the same scope, whether or not it can be gone on with. */
  before: Working | null;
  /** Its sync never let that one go: its server died or stalled, and may still be writing it. */
  abandoned: boolean;
}

/**
 * Takes the copy's claim for a sync, in one transaction with marking the
 * source's sync running: a working copy whose sync let its claim go is
 * renamed to this claim's and gone on with (if begun for the same scope),
 * under this server's name where it is on its own disk; one whose sync
 * still holds a claim is left alone. Null when the sync's job is another
 * run's by now, which takes the claim itself.
 */
async function takeClaim(
  services: Services,
  datasourceId: string,
  claim: string,
  scope: Json,
  began: Date,
  work: WorkPlace,
  holdsJob: Run["holdsJob"],
): Promise<Taken | null> {
  return transaction(services.db, async (tx) => {
    if (!(await holdsJob(tx))) return null;
    await copyRow(tx, datasourceId, began);
    const [row] = await tx
      .select()
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, datasourceId))
      .for("update");
    if (!row) throw new NoviError("not-found", "There is no such data source.");
    const now = await databaseNow(tx);
    let working: Working | null = null;
    const before = row.working !== null && same(row.working.scope, scope) ? row.working : null;
    const abandoned = before !== null && row.claim !== null;
    if (before !== null && !abandoned) {
      const mine = workingFile(claim);
      await renameWorking(work.folder, before.file, mine);
      working = { ...before, file: mine, server: serverOf(services, work) };
    }
    // This pass counts as one without an outcome until it records how it ended.
    const unended = row.unendedPasses;
    await tx
      .update(syncedCopies)
      .set({ claim, working, unendedPasses: unended + 1, updatedAt: began })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({ syncStatus: "running", syncStartedAt: began })
      .where(eq(dataSources.id, datasourceId));
    return {
      row: { ...row, claim, working },
      working,
      databaseNow: now,
      unended,
      before,
      abandoned,
    };
  });
}

/** A failure of a sync, as `fail` records it: what to throw, and whether its working copy is kept. */
interface Failure {
  error: unknown;
  /** Discard the working copy: going on with it would meet the same end. */
  discard?: boolean;
}

/**
 * One pass of a synced source's copy, as the job `jobId` runs it: see the
 * module comment. Returns how it ended; a failure is recorded on the source
 * (while the sync holds its claim) and thrown, so the job is tried again,
 * or as `WouldRepeat` where the next pass would meet it again.
 *
 * `afterPublish` is what follows a publish (the job reads the copy's tables): it
 * runs while the sync still holds its claim, and writes only while `hold`
 * finds it held, in each transaction it writes in, so a server whose job
 * was taken from it after it published writes nothing over the sync that
 * took it. The claim is let go after it, however it ends. It does not run
 * when the sync's signal has aborted.
 */
export async function syncCopy(
  services: Services,
  datasourceId: string,
  options: {
    jobId: string;
    /** Whether the job is still the run's (`JobRun.holds`); always, for a sync no queue runs. */
    holdsJob?: (tx: Executor) => Promise<boolean>;
    signal: AbortSignal;
    budgetMs?: number;
    afterPublish?: (hold: SyncHold) => Promise<void>;
  },
): Promise<CopyOutcome> {
  const [source] = await services.db
    .select()
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) return "unfinished";
  const kind = services.syncedKinds.get(source.engine);
  if (!kind) {
    throw new NoviError(
      "unsupported",
      `This server has no kind of synced source "${source.engine}". It may have been removed from this build.`,
    );
  }
  if (options.signal.aborted) return "unfinished";
  const config = configOf(services, source);
  const secrets = secretsOf(kind.form, config);
  const scope: Json = kind.scope(config);
  // What a round is begun with, kept only as a digest under the server's key (`working.settings`).
  const settings = services.secrets.digest("synced-round", roundSettings(kind, config));
  const claim = token();
  const began = services.clock.now();
  const folder = copyFolder(services.config.syncDir, datasourceId);
  const work = await workPlace(services, datasourceId);
  const holdsJob = options.holdsJob ?? (async () => true);
  const taken = await takeClaim(services, datasourceId, claim, scope, began, work, holdsJob);
  if (taken === null) {
    services.logger.warn("A synced source's sync did not begin: another run has its job.", {
      datasourceId,
    });
    return "unfinished";
  }
  const run: Run = {
    services,
    datasourceId,
    claim,
    jobId: options.jobId,
    holdsJob,
    began,
    secrets,
    folder,
    work,
    settings,
    files: kind.managedFiles === true,
    keeps: false,
    trace: null,
    held: [],
  };
  if (taken.unended >= MAX_UNENDED_PASSES) return stoppedServers(run, taken);
  let rows = 0;
  let requests = 0;
  let outcome: CopyOutcome;
  const attempt = (from: Taken) =>
    syncHeld(run, kind, config, scope, from, options, (counts) => {
      rows = counts.rows;
      requests = counts.requests;
    });
  try {
    outcome = await attempt(taken).catch(async (error) => {
      if (!run.keeps || !(error instanceof SyncFailure) || !isTooLarge(error.failure.error))
        throw error;
      // A copy that keeps rows of the one before can be larger than one made of the same files
      // from nothing, which is what the limits are on: refused only if that is too large as well.
      const again = await held(services, datasourceId, claim, async (tx) => {
        await readFilesAgain(tx, datasourceId);
        return true;
      });
      if (again === null) throw error;
      run.keeps = false;
      run.settings = settings;
      const marks = { version: 1 as const, tables: {} };
      return attempt({ ...taken, working: null, row: { ...taken.row, marks, working: null } });
    });
  } catch (error) {
    const failure: Failure =
      error instanceof SyncFailure ? error.failure : { error, discard: false };
    const recorded = await fail(run, rows, requests, failure);
    // One the next pass would meet again ends the round; the queue does not try it again.
    throw failure.discard ? new WouldRepeat(recorded) : recorded;
  }
  if (outcome !== "published") return outcome;
  try {
    if (options.afterPublish && !options.signal.aborted)
      await options.afterPublish(holding(datasourceId, claim));
  } finally {
    // Let go whatever followed; where it cannot be written, the next sync takes the claim anyway.
    await held(services, datasourceId, claim, (tx) =>
      tx
        .update(syncedCopies)
        .set({ claim: null, unendedPasses: 0, updatedAt: services.clock.now() })
        .where(eq(syncedCopies.datasourceId, datasourceId)),
    ).catch(() => undefined);
  }
  return outcome;
}

/**
 * Whether `claim` is still the copy's, holding the copy's row until the
 * transaction `tx` ends: the condition of every write that follows a
 * publish. Shared, so readers do not wait on each other; a sync taking the
 * claim waits for it, and is taken first in each transaction, before the
 * source's row, as every sync's write takes them.
 */
function holding(datasourceId: string, claim: string): SyncHold {
  return async (tx) => {
    const found = await tx
      .select({ id: syncedCopies.datasourceId })
      .from(syncedCopies)
      .where(and(eq(syncedCopies.datasourceId, datasourceId), eq(syncedCopies.claim, claim)))
      .for("share");
    return found.length > 0;
  };
}

/** A failure that says what to do with the working copy. */
class SyncFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure) {
    super("A sync failed.");
    this.failure = failure;
  }
}

/** What a sync's steps share. */
interface Run {
  services: Services;
  datasourceId: string;
  claim: string;
  jobId: string;
  /** Whether the job is still this run's, held so until the transaction ends. */
  holdsJob: (tx: Executor) => Promise<boolean>;
  began: Date;
  secrets: string[];
  /** The source's folder of copies, which every server sees. */
  folder: string;
  /** Where it writes its working copy. */
  work: WorkPlace;
  /** What this sync's round is begun with: see `working.settings`. */
  settings: string;
  files: boolean;
  /** Whether its copy keeps rows of the published one, of a source fed by files. */
  keeps: boolean;
  /** The answers its service gave, once it connects: for words that hold none of the service's. */
  trace: ServiceTrace | null;
  /** Values its kind holds that are as secret as the form's (`SyncedContext.heldSecret`). */
  held: string[];
}

/** The sync, once its claim is taken: everything that may fail goes to `fail` through its caller. */
async function syncHeld(
  run: Run,
  kind: SyncedKind,
  config: FormValue,
  scope: Json,
  taken: Taken,
  options: { jobId: string; signal: AbortSignal; budgetMs?: number },
  counted: (counts: { rows: number; requests: number }) => void,
): Promise<CopyOutcome> {
  const { services, datasourceId, claim, folder, work } = run;
  const row = taken.row;
  const inputs = kind.managedFiles ? await copyInputs(services, datasourceId) : null;
  if (inputs)
    run.settings = services.secrets.digest(
      "synced-files",
      JSON.stringify([run.settings, inputs.pending?.id, inputs.files]),
    );
  // The folder's id, recorded with the copy this sync publishes.
  const madeIn = await claimSyncFolder(services.db, services.config.syncDir);

  // What the copy builds on: the published copy, unless it starts over.
  let startOver = row.file === null || !same(row.scope, scope);
  let note: string | undefined;
  let base: Parameters<typeof WorkingCopy.open>[0]["base"] = null;
  if (row.file !== null) {
    // A server that cannot see the copy questions read is not sharing the folder: it refuses,
    // so it never publishes a copy the other servers cannot see.
    const file = join(folder, row.file);
    let text: string;
    try {
      text = await readFile(`${file}.json`, "utf8");
    } catch {
      throw await copyNotFound(services.config.syncDir, row.folder);
    }
    const read = readDeclaration(text);
    switch (read.kind) {
      case "ok":
        if (!startOver) {
          const marks = row.marks.tables;
          base = {
            file,
            declaration: read.declaration,
            marks: inputs && kind.addsTo ? kind.addsTo(marks, inputs.files) : marks,
            ...(inputs ? { name: row.file } : {}),
          };
          run.keeps = inputs !== null && Object.keys(base.marks).length > 0;
        }
        break;
      case "newer":
        throw new NoviError(
          "unsupported",
          `This data source's copy was written by a newer release of Novi${read.release ? ` (${read.release})` : ""}, which this server cannot build on. Run that release or a later one, or start the copy over.`,
        );
      case "older":
        startOver = true;
        note = "The copy was written by an older release of Novi, so this sync made it again.";
        break;
      case "damaged":
        startOver = true;
        note = "The copy's description beside it was damaged, so this sync made it again.";
        break;
    }
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await mkdir(work.folder, { recursive: true, mode: 0o700 });

  // The working copy of this round: gone on with only for what it was begun for (its scope), and
  // with what it was begun with (the source's sign-in and settings but those that read alike).
  let working = taken.working;
  if (working !== null && (!same(working.scope, scope) || working.settings !== run.settings)) {
    if (same(working.scope, scope)) {
      note ??=
        "The source's sign-in or settings changed during this sync's round, so it began the round again from the copy before.";
    }
    await removeCopy(work.folder, working.file);
    working = null;
  }
  let gone = taken.abandoned;
  if (working !== null && !(await exists(join(work.folder, working.file)))) {
    working = null;
    gone = true;
  }
  if (gone && !work.shared) {
    note ??=
      "The sync before this one left no working copy this server can go on with, so this one began again.";
    services.logger.warn(
      "A synced source's sync begins again: the one before left no working copy this server can go on with.",
      { datasourceId },
    );
  }
  /**
   * When the round under way began, where a working copy may be begun again
   * for want of the one before on this server's disk: the round's bound
   * (`SYNC_ROUND_MS`) counts from its first pass, however often servers
   * take it from each other.
   */
  const roundBegan =
    !work.shared && taken.before?.settings === run.settings
      ? taken.before.roundStartedAt
      : undefined;
  const begin = async (): Promise<Working> => {
    const fresh: Working = {
      version: 1,
      file: workingFile(claim),
      scope,
      startedAt: run.began.toISOString(),
      roundStartedAt: roundBegan ?? taken.databaseNow.toISOString(),
      settings: run.settings,
      server: serverOf(services, work),
      requests: 0,
    };
    await removeCopy(work.folder, fresh.file);
    const recorded = await held(services, datasourceId, claim, (tx) =>
      tx
        .update(syncedCopies)
        .set({ working: fresh, updatedAt: services.clock.now() })
        .where(eq(syncedCopies.datasourceId, datasourceId)),
    );
    if (recorded === null) throw lostClaim();
    return fresh;
  };
  if (working === null) working = await begin();
  else if (working.roundStartedAt === undefined) {
    working = { ...working, roundStartedAt: taken.databaseNow.toISOString() };
  }

  // A round that began more than a day ago ends here.
  const roundAge = taken.databaseNow.getTime() - Date.parse(working.roundStartedAt ?? "");
  if (roundAge >= SYNC_ROUND_MS) {
    return endRound(run, working, row.asOf, "too-old", 0);
  }

  const limitBytes = await copyLimitBytes(services, datasourceId);
  const open = (file: string) =>
    WorkingCopy.open(
      {
        file: join(work.folder, file),
        base,
        tempDirectory: join(work.folder, `${file}.tmp`),
        files: inputs?.paths,
      },
      {
        of: datasourceId,
        ended: engineWarning(services.logger, "writing a synced copy", datasourceId),
      },
      (rows) => {
        latest = { ...latest, rows };
      },
    );
  let copy: WorkingCopy;
  try {
    copy = await open(working.file);
  } catch (error) {
    // Of another release, or still held (it should not be: its sync let it go): begin anew.
    const other = isOtherWorkingCopy(error);
    if (inputs && base !== null && !other) {
      // The published copy is damaged, gone, or not that one. The files it was made of are here.
      base = null;
      note ??= "The copy before could not be used, so this sync made it again from its files.";
    } else if (!(other || (isNoviError(error) && error.code === "unavailable"))) {
      throw error;
    }
    await removeCopy(work.folder, working.file);
    working = await begin();
    copy = await open(working.file);
  }
  const ours = working;

  let requests = 0;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  let latest: { table: string | null; tablesRead: number; rows: number } = {
    table: null,
    tablesRead: 0,
    rows: copy.rows,
  };
  // Where the pass has got, written as it goes; whether an administrator asked it to stop; and
  // whether it still holds its claim (a pass that lost it stops).
  let watching = true;
  let tick: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    tick = tick
      .then(async () => {
        if (!watching) return;
        const state = await held(services, datasourceId, claim, async (tx, current) => {
          await tx
            .update(dataSources)
            .set({ syncProgress: progressOf(latest, "time-limit") })
            .where(eq(dataSources.id, datasourceId));
          if (inputs) await reportFileRows(tx, inputs, latest.rows);
          return { stopJobId: current.stopJobId };
        });
        if (state === null) stop.abort(lostClaim());
        else if (state.stopJobId === options.jobId) stop.abort();
      })
      .catch(() => undefined);
  }, PROGRESS_EVERY_MS);
  timer.unref();
  /** Stops watching, once what it was writing has been written. */
  const unwatch = async () => {
    watching = false;
    clearInterval(timer);
    await tick;
  };
  const closeAll = async () => {
    await unwatch();
    await copy.close();
  };

  let end: PassEnd;
  let connection: Awaited<ReturnType<SyncedKind["connect"]>>;
  const watched = watchService(
    services.connections.service({
      onRequest: () => counted({ rows: copy.rows, requests: ++requests }),
    }),
  );
  run.trace = watched.trace;
  run.held = watched.held;
  try {
    connection = await kind.connect(
      config,
      inputs ? { ...watched.context, files: inputs.files } : watched.context,
    );
  } catch (error) {
    await closeAll();
    throw error;
  }
  const budgetMs = options.budgetMs ?? COPY_PASS_MS;
  const passBegan = Date.now();
  try {
    end = await runPass({
      connection,
      copy,
      signal,
      until: passBegan + budgetMs,
      progress: (progress) => {
        latest = progress;
        counted({ rows: progress.rows, requests });
      },
      check: () => checkRoom(work, folder, ours.file, limitBytes),
    });
  } catch (error) {
    await closeAll();
    await connection.close().catch(() => undefined);
    // A sync that lost its claim stops however its pull ended, and records nothing.
    if (stop.signal.aborted && stop.signal.reason === lostReason) return lost(run);
    throw new SyncFailure({ error, discard: discards(error) });
  }
  await connection.close().catch(() => undefined);
  counted({ rows: end.rows, requests });
  /** Whether an administrator asked it to stop, as far as the watch has seen. */
  const stopAsked = () => stop.signal.aborted && stop.signal.reason !== lostReason;
  const record = (outcome: "published" | "stopped" | "waiting", now: Date) => ({
    version: 1 as const,
    startedAt: run.began.toISOString(),
    endedAt: now.toISOString(),
    rows: end.rows,
    requests,
    outcome,
    ...(note ? { note } : {}),
  });

  // Read late: the next pass, which finds nothing left to read, finishes it and copies it over.
  const late = Date.now() - passBegan > budgetMs / 2 && end.batches + end.pullsEnded > 0;
  if (end.finished && (stopAsked() || (!work.shared && late))) {
    const stoppedBy = stopAsked() ? "stopped" : "time-limit";
    end = { ...end, finished: false, stoppedBy, retryAfterMs: null, table: null };
  }

  if (!end.finished) {
    await closeAll();
    if (stop.signal.aborted && stop.signal.reason === lostReason) return lost(run);
    const now = services.clock.now();
    // A pass that wrote nothing and ended no pull, for no reason but its time: the round is stuck.
    if (end.stoppedBy === "time-limit" && end.batches === 0 && end.pullsEnded === 0) {
      return endRound(
        run,
        { ...ours, requests: ours.requests + requests },
        row.asOf,
        "no-progress",
        requests,
      );
    }
    const requested = end.stoppedBy === "stopped" && stopAsked();
    if (requested && run.files) throw stoppedUpload();
    const waitUntil =
      end.stoppedBy === "throttled" ? new Date(now.getTime() + (end.retryAfterMs ?? 60_000)) : null;
    const recorded = await heldWithJob(run, async (tx) => {
      await tx
        .update(syncedCopies)
        .set({
          working: await asLeft(tx, ours, requests),
          lastRun: record(end.stoppedBy === "throttled" ? "waiting" : "stopped", now),
          waitUntil,
          stopJobId: clearStopOf(options.jobId),
          claim: null,
          unendedPasses: 0,
          updatedAt: now,
        })
        .where(eq(syncedCopies.datasourceId, datasourceId));
      await tx
        .update(dataSources)
        .set({
          syncStatus: "incomplete",
          syncProgress: progressOf(
            end,
            requested ? "requested" : end.stoppedBy === "stopped" ? "stopped" : "time-limit",
          ),
          lastSyncError: stoppedWords(end, requested, row.asOf, waitUntil),
        })
        .where(eq(dataSources.id, datasourceId));
      return true;
    });
    if (recorded === null) return letGo(run, ours, requests);
    services.logger.info("A synced source's sync stopped before it read everything.", {
      datasourceId,
      stoppedBy: requested ? "requested" : end.stoppedBy,
      rowCount: end.rows,
      requests,
    });
    return "unfinished";
  }

  // Finished: the working copy becomes the next generation, if this sync still holds the claim,
  // its job is still its own, and no one asked it to stop. All three are watched until then.
  if (signal.aborted) {
    await closeAll();
    return letGo(run, ours, requests);
  }
  // A name that says nothing: SQL on the copy can read its file's path (docs/architecture.md).
  const file = `copy-${token()}.duckdb`;
  let marks: Awaited<ReturnType<WorkingCopy["marks"]>>;
  let declaration: Awaited<ReturnType<WorkingCopy["finish"]>> & { release: string };
  try {
    marks = await copy.marks();
    declaration = { ...(await copy.finish(file)), release: RELEASE };
    // Its last statements and the log folded into it can grow it past what its batches left. One
    // that is gone was tidied away after this sync lost its claim, which the publication finds.
    checkSize(await fileBytes(join(work.folder, ours.file)), limitBytes);
  } catch (error) {
    await unwatch();
    throw new SyncFailure({ error, discard: discards(error) });
  }
  // Closed so, it cannot be gone on with: no server's next pass is worth waiting for.
  const closed: Working = { ...ours, server: undefined };
  /** Not published after all, for the reason the watch or the publication found. */
  const unpublished = async (requested: boolean): Promise<CopyOutcome> => {
    await unwatch();
    if (!requested) return letGo(run, closed, requests);
    if (run.files) throw stoppedUpload();
    return stopFinished(run, closed, latest, requests, record, row.asOf);
  };
  const generation = row.generation + 1;
  const from = join(folder, ours.file);
  const to = join(folder, file);
  /**
   * Not published: the file goes back to its working name, for this sync's
   * record to name. One carried over from this server's disk is still there.
   */
  const putBack = async () => {
    if (!work.shared) await Promise.all([removeCopy(folder, ours.file), removeCopy(folder, file)]);
    else if ((await exists(to)) && !(await exists(from)))
      await rename(to, from).catch(() => undefined);
    await rm(`${to}.json`, { force: true }).catch(() => undefined);
  };
  if (!work.shared) {
    try {
      await carryOver(join(work.folder, ours.file), from, signal);
    } catch (error) {
      await putBack().catch(() => undefined);
      if (signal.aborted) return unpublished(stopAsked());
      await unwatch();
      throw new SyncFailure({ error, discard: discards(error) });
    }
  }
  await unwatch();
  let bytes = 0;
  let published: boolean;
  /** Asked to stop since the watch last looked. */
  let stoppedLast = false;
  try {
    published =
      (await heldWithJob(run, async (tx, current) => {
        // The last word on a stop: one recorded from here on finds this copy published.
        stoppedLast = current.stopJobId === options.jobId;
        // A sync whose job was taken from it (its signal aborted) publishes nothing.
        if (stoppedLast || signal.aborted || current.generation !== row.generation) return false;
        // Renamed, and described, while the row is held, before the row names it.
        if (await exists(from)) await rename(from, to);
        await writeFile(`${to}.json`, JSON.stringify(declaration));
        bytes = (await stat(to)).size;
        try {
          checkSize(bytes, limitBytes);
          if (inputs) await publishFiles(services, tx, inputs.pending, generation, bytes);
        } catch (error) {
          if (isNoviError(error)) throw new SyncFailure({ error, discard: true });
          throw error;
        }
        const now = services.clock.now();
        // Read by questions until this commits: how long it is kept counts from here, on the
        // clock `tidyCopies` judges it by.
        const retiredAt = (await databaseNow(tx)).toISOString();
        await tx
          .update(syncedCopies)
          .set({
            generation,
            file,
            folder: madeIn,
            asOf: new Date(ours.startedAt),
            bytes,
            scope,
            marks: { version: 1, tables: marks },
            working: null,
            // The claim is kept: what follows the publish is written under it (`syncCopy`).
            superseded: {
              version: 1,
              files: [
                ...current.superseded.files,
                ...(current.file === null ? [] : [{ file: current.file, at: retiredAt }]),
              ].slice(-1000),
            },
            lastRun: { ...record("published", now), requests: ours.requests + requests },
            waitUntil: null,
            updatedAt: now,
          })
          .where(eq(syncedCopies.datasourceId, datasourceId));
        // Results kept from the copy before are not served as this one's; reading its tables
        // begins a round of its own.
        await tx
          .update(dataSources)
          .set({ syncProgress: null, lastSyncError: null })
          .where(eq(dataSources.id, datasourceId));
        await advanceMetadataGeneration(services, tx, datasourceId);
        return true;
      })) === true;
  } catch (error) {
    // The transaction failed, or its COMMIT was made and the answer lost: the row decides.
    const found = await (async () => {
      const [row] = await services.db
        .select({ file: syncedCopies.file })
        .from(syncedCopies)
        .where(eq(syncedCopies.datasourceId, datasourceId));
      return row ?? null;
    })().catch(() => undefined);
    // Unread, nothing is renamed: the next sync that takes the claim finds the row as it is.
    if (found === undefined) throw error;
    if (found?.file !== file) {
      await putBack();
      throw error;
    }
    published = true;
  }
  if (!published) {
    await putBack();
    return unpublished(stoppedLast || stopAsked());
  }
  if (!work.shared) await removeCopy(work.folder, ours.file).catch(() => undefined);
  await services.connections.invalidate(datasourceId);
  services.logger.info("Published a synced source's copy.", {
    datasourceId,
    jobId: options.jobId,
    generation,
    rowCount: end.rows,
    requests: ours.requests + requests,
    bytes,
  });
  return "published";
}

/**
 * Copies a finished working copy from this server's disk to `to`, in the
 * folder servers share: when it returns the file is whole, flushed, and
 * closed, as another server must find it before it can learn its name.
 */
async function carryOver(from: string, to: string, signal: AbortSignal): Promise<void> {
  await checkDisk(dirname(to), "shared", (await stat(from)).size);
  const source = await openFile(from, "r");
  try {
    const target = await openFile(to, "w");
    try {
      const piece = Buffer.allocUnsafe(1024 ** 2);
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(piece, 0, piece.length, null);
        if (bytesRead === 0) break;
        await target.appendFile(piece.subarray(0, bytesRead));
      }
      await target.sync();
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

/** What a pass's signal aborts with when its claim was taken by another sync. */
const lostReason = new NoviError(
  "unavailable",
  "Another sync of this data source took over from this one.",
);
const lostClaim = () => lostReason;

/**
 * A sync that lost its claim: it writes nothing more, and leaves its
 * working copy (named for its claim, so no other sync writes it) to be
 * removed once old.
 */
function lost(run: Run): CopyOutcome {
  run.services.logger.warn(
    "A synced source's sync ended without recording anything: another sync took it over.",
    { datasourceId: run.datasourceId },
  );
  return "unfinished";
}

/**
 * A sync that may not say how it ended (its job is another run's by now),
 * or a finished one that may not publish (its server is stopping): if it
 * still holds the claim, it lets it go, keeping its working copy (`working`,
 * or the row's where that is null) for the next sync, and any stop for the
 * run that has the job; otherwise it records nothing.
 */
async function letGo(run: Run, working: Working | null, requests: number): Promise<CopyOutcome> {
  const { services, datasourceId } = run;
  const now = services.clock.now();
  const recorded = await held(services, datasourceId, run.claim, async (tx, current) => {
    const kept = working ?? current.working;
    await tx
      .update(syncedCopies)
      .set({
        working: kept === null ? null : await asLeft(tx, kept, requests),
        claim: null,
        unendedPasses: 0,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "incomplete",
        lastSyncError: `The sync was stopped before it could publish. ${current.asOf === null ? "There is no copy to read yet." : "Questions read the copy before."} The next sync goes on.`,
      })
      .where(eq(dataSources.id, datasourceId));
    return true;
  }).catch(() => null);
  return recorded === null ? lost(run) : "unfinished";
}

/**
 * A working copy as its sync lets it go, having sent `requests` more: one
 * only its server has says when, for the servers that leave it that
 * server's next pass (`maySync`).
 */
async function asLeft(tx: Executor, working: Working, requests: number): Promise<Working> {
  const now = working.server === undefined ? undefined : (await databaseNow(tx)).toISOString();
  return { ...working, requests: working.requests + requests, leftAt: now, seenAt: now };
}

/** What an administrator who stops an upload reads: its file is not kept to go on with. */
const stoppedUpload = () =>
  new SyncFailure({
    error: new NoviError(
      "query-cancelled",
      "An administrator stopped this upload. Choose the file again.",
    ),
    discard: true,
  });

/**
 * Ends a sync an administrator stopped once it had read everything and
 * closed its working copy, before it published it: nothing is published,
 * and that copy, which cannot be gone on with, is let go.
 */
async function stopFinished(
  run: Run,
  working: Working,
  progress: Parameters<typeof progressOf>[0],
  requests: number,
  record: (outcome: "stopped", now: Date) => NonNullable<CopyRow["lastRun"]>,
  asOf: Date | null,
): Promise<CopyOutcome> {
  const { services, datasourceId, work } = run;
  const now = services.clock.now();
  const recorded = await heldWithJob(run, async (tx) => {
    await tx
      .update(syncedCopies)
      .set({
        working: null,
        lastRun: record("stopped", now),
        waitUntil: null,
        stopJobId: clearStopOf(run.jobId),
        claim: null,
        unendedPasses: 0,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "incomplete",
        syncProgress: progressOf(progress, "requested"),
        lastSyncError: `Stopped before it was published. ${asOf === null ? "There is no copy to read yet, and the next sync begins again." : "Questions read the copy before, and the next sync begins again from it."}`,
      })
      .where(eq(dataSources.id, datasourceId));
    return true;
  });
  if (recorded === null) return letGo(run, working, requests);
  await removeCopy(work.folder, working.file).catch(() => undefined);
  services.logger.info("A synced source's sync was stopped before it published its copy.", {
    datasourceId,
  });
  return "unfinished";
}

/**
 * Ends the round instead of running a pass after `MAX_UNENDED_PASSES` that
 * took the claim and left no outcome: their servers died or stalled before
 * recording how they ended. Its working copy is let go (`tidyCopies`
 * removes the file once nothing writes it); questions read the copy before;
 * and the source is not read again until an administrator asks (`syncAgain`).
 */
async function stoppedServers(run: Run, taken: Taken): Promise<CopyOutcome> {
  const { services, datasourceId } = run;
  const now = services.clock.now();
  const kept =
    taken.row.asOf === null ? "There is no copy to read yet." : "Questions read the copy before.";
  const recorded = await heldWithJob(run, async (tx) => {
    if (run.files)
      await failFiles(
        tx,
        datasourceId,
        "This upload could not finish. Ask an administrator to check the data source.",
      );
    await tx
      .update(syncedCopies)
      .set({
        working: null,
        claim: null,
        // Kept at the most, so the schedule leaves the source to an administrator.
        unendedPasses: MAX_UNENDED_PASSES,
        stopJobId: clearStopOf(run.jobId),
        lastRun: {
          version: 1,
          startedAt: run.began.toISOString(),
          endedAt: now.toISOString(),
          rows: 0,
          requests: 0,
          outcome: "failed",
        },
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "failed",
        syncProgress: null,
        // "Twice": `MAX_UNENDED_PASSES` passes.
        lastSyncError: `The sync stopped the server running it twice in a row before it could say how it ended (the server ran out of memory, or something stopped it), so Novi does not read this source again until an administrator asks. ${kept} Sync now to try again, or start the copy over.`,
      })
      .where(eq(dataSources.id, datasourceId));
    return true;
  });
  if (recorded === null) return lost(run);
  services.logger.warn(
    "A synced source's sync stopped the server running it in passes in a row; it is not read again until an administrator asks.",
    { datasourceId, passes: taken.unended },
  );
  return "unfinished";
}

/**
 * Lets a source whose passes stopped their servers (`stoppedServers`) be
 * read again: what an administrator's "Sync now" does before it queues the
 * sync. A source whose passes are not held so is left as it is, so a count
 * under way is kept.
 */
export async function syncAgain(executor: Executor, datasourceId: string): Promise<void> {
  await executor
    .update(syncedCopies)
    .set({ unendedPasses: 0 })
    .where(
      and(
        eq(syncedCopies.datasourceId, datasourceId),
        sql`${syncedCopies.claim} is null`,
        sql`${syncedCopies.unendedPasses} >= ${MAX_UNENDED_PASSES}`,
      ),
    );
}

/**
 * Has the next sync of a source fed by files read each of them again,
 * whatever its copy holds of them: what an administrator's "Sync now" does
 * before it queues the sync, so that it mends a damaged copy. Questions
 * read the copy there is until then. A working copy no sync holds goes too.
 */
export async function readFilesAgain(executor: Executor, datasourceId: string): Promise<void> {
  await executor
    .update(syncedCopies)
    .set({
      marks: { version: 1, tables: {} },
      working: sql`case when ${syncedCopies.claim} is null then null else ${syncedCopies.working} end`,
    })
    .where(eq(syncedCopies.datasourceId, datasourceId));
}

/** Whether a failure is of a limit on the copy's size. */
function isTooLarge(error: unknown): boolean {
  return isNoviError(error) && error.details?.tooLarge === true;
}

/** Whether a failure means the working copy cannot be gone on with. */
function discards(error: unknown): boolean {
  return isNoviError(error) && error.details?.discardWorking === true;
}

/** Bytes of the source's largest copy. */
async function copyLimitBytes(services: Services, datasourceId: string): Promise<number> {
  const [row] = await services.db
    .select({ limit: dataSources.copyLimitGb })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  return (row?.limit ?? DEFAULT_COPY_LIMIT_GB) * 1024 ** 3;
}

/** A file's bytes; none for one that is not there. */
const fileBytes = async (path: string): Promise<number> =>
  (await stat(path).catch(() => null))?.size ?? 0;

/** Bytes a working copy takes: its file, its log, and its temporary folder's files. */
async function workingBytes(folder: string, file: string): Promise<number> {
  let total = 0;
  for (const path of [join(folder, file), join(folder, `${file}.wal`)]) {
    total += await fileBytes(path);
  }
  const temporary = join(folder, `${file}.tmp`);
  for (const entry of await readdir(temporary).catch(() => [] as string[])) {
    total += await fileBytes(join(temporary, entry));
  }
  return total;
}

/** Refuses a copy of more bytes than the source's largest copy. */
function checkSize(bytes: number, limitBytes: number): void {
  if (bytes <= limitBytes) return;
  throw new NoviError(
    "datasource-unavailable",
    `The sync stopped: the copy it was making grew past this data source's largest copy (${Math.round(limitBytes / 1024 ** 3)} GB). Raise it in the source's advanced options, or read less of the service. The copy before is kept.`,
    { details: { discardWorking: true, tooLarge: true } },
  );
}

/**
 * Between batches: refuses to go on when the working copy has grown past
 * the source's largest copy, or the disk it is on is nearly full, or the
 * one its published copy goes to, `folder`, would be.
 */
async function checkRoom(
  work: WorkPlace,
  folder: string,
  file: string,
  limitBytes: number,
): Promise<void> {
  const size = await workingBytes(work.folder, file);
  checkSize(size, limitBytes);
  await checkDisk(work.folder, work.shared ? "shared" : "own");
  if (!work.shared) await checkDisk(folder, "shared", size);
}

const DISCARD = { details: { discardWorking: true } };

/** Refuses to go on when the disk `folder` is on would be nearly full with `more` bytes on it. */
async function checkDisk(folder: string, whose: "shared" | "own", more = 0): Promise<void> {
  const disk = await statfs(folder);
  const free = Number(disk.bavail) * Number(disk.bsize) - more;
  const total = Number(disk.blocks) * Number(disk.bsize);
  if (free < Math.max(MIN_FREE_BYTES, total * MIN_FREE_SHARE)) {
    throw new NoviError(
      "datasource-unavailable",
      whose === "shared"
        ? "The sync stopped: the disk Novi keeps copies on is nearly full. Free some space there, or give NOVI_SYNC_DIR a larger disk; the copy before is kept."
        : "The sync stopped: the disk this server makes copies on is nearly full. Free some space there, or give NOVI_SYNC_WORK_DIR a larger disk; the copy before is kept.",
      DISCARD,
    );
  }
}

/**
 * Ends a round that cannot finish (`too-old`, `no-progress`): its working
 * copy is discarded, and the next sync begins again from the copy questions
 * read. Recorded while the sync holds its claim.
 */
async function endRound(
  run: Run,
  working: Working,
  asOf: Date | null,
  why: "too-old" | "no-progress",
  requests: number,
): Promise<CopyOutcome> {
  const { services, datasourceId, work } = run;
  const now = services.clock.now();
  const recorded = await heldWithJob(run, async (tx) => {
    if (run.files) await failFiles(tx, datasourceId, unfinishedWords(why, asOf));
    await tx
      .update(syncedCopies)
      .set({
        working: null,
        claim: null,
        unendedPasses: 0,
        stopJobId: clearStopOf(run.jobId),
        lastRun: {
          version: 1,
          startedAt: run.began.toISOString(),
          endedAt: now.toISOString(),
          rows: 0,
          requests,
          outcome: "unfinished",
        },
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "unfinished",
        syncProgress: null,
        lastSyncError: unfinishedWords(why, asOf),
      })
      .where(eq(dataSources.id, datasourceId));
    return true;
  });
  if (recorded === null) return letGo(run, working, 0);
  await removeCopy(work.folder, working.file);
  services.logger.warn("A synced source's sync did not finish; the next one begins again.", {
    datasourceId,
    why,
  });
  return "unfinished";
}

/** What an administrator reads about a round that ended before it read everything. */
function unfinishedWords(why: "too-old" | "no-progress", asOf: Date | null): string {
  const kept =
    asOf === null
      ? "The next sync begins again."
      : "Questions read the copy before, and the next sync begins again from it.";
  return why === "too-old"
    ? `It was still reading after ${Math.round(SYNC_ROUND_MS / 3_600_000)} hours. ${kept}`
    : `Its last pass read nothing from the service in its time. ${kept}`;
}

/** A pass's progress as the source's sync progress. */
function progressOf(
  progress: { table: string | null; tablesRead: number; rows: number },
  stoppedBy: SyncProgress["stoppedBy"],
): SyncProgress {
  return {
    tables: progress.tablesRead,
    schemas: 0,
    through: progress.table === null ? null : { schema: null, name: progress.table },
    stoppedBy,
    rows: progress.rows,
  };
}

/** What an administrator reads about a sync that stopped before it read everything. */
function stoppedWords(
  end: Extract<PassEnd, { finished: false }>,
  requested: boolean,
  asOf: Date | null,
  waitUntil: Date | null,
): string {
  const kept =
    asOf === null
      ? "There is no copy to read yet."
      : "Questions read the copy before until it finishes.";
  if (requested) return `Stopped. ${kept} The next sync goes on from where this one stopped.`;
  if (end.stoppedBy === "throttled") {
    return `The service asked Novi to wait, so the sync goes on at ${waitUntil?.toISOString() ?? "a later time"}. ${kept}`;
  }
  return `The sync goes on in its next pass. ${kept}`;
}

/**
 * Records a failed sync on the source, while it holds its claim, and
 * returns the error to throw. Its words are a person's to read: the form's
 * secrets are taken out of them and their length bounded.
 */
async function fail(run: Run, rows: number, requests: number, failure: Failure): Promise<unknown> {
  const { services, datasourceId, work } = run;
  const { error } = failure;
  const now = services.clock.now();
  // The service's words may echo a secret of the form's or the kind's: what is kept, logged, or
  // thrown on (the job queue logs it) is cleaned of them, or in Novi's words only.
  const cleaned = errorWithoutSecrets(error, [...run.secrets, ...run.held], {
    doing: "The sync failed.",
    trace: run.trace,
  });
  const message = isNoviError(error)
    ? cleaned.message
    : "The sync failed unexpectedly; the server log has details.";
  if (!isNoviError(error)) {
    services.logger.warn("A synced source's sync failed.", { datasourceId, error: cleaned });
  }
  let discarded: string | null = null;
  const recorded = await heldWithJob(run, async (tx, current) => {
    const working = current.working;
    if (failure.discard && working !== null) discarded = working.file;
    if (run.files) {
      // A lost writer can resume with the same immutable files. Keep the
      // reservation only while this job has another attempt to do so.
      const [job] = await tx
        .select({ attempt: jobs.attempts, limit: jobs.maxAttempts })
        .from(jobs)
        .where(eq(jobs.id, run.jobId));
      if (failure.discard || !job || job.attempt >= job.limit)
        await failFiles(tx, datasourceId, message, error);
    }
    await tx
      .update(syncedCopies)
      .set({
        working: working === null || failure.discard ? null : await asLeft(tx, working, requests),
        lastRun: {
          version: 1,
          startedAt: run.began.toISOString(),
          endedAt: now.toISOString(),
          rows,
          requests,
          outcome: "failed",
        },
        stopJobId: clearStopOf(run.jobId),
        claim: null,
        unendedPasses: 0,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({ syncStatus: "failed", lastSyncError: message, syncProgress: null })
      .where(eq(dataSources.id, datasourceId));
    return true;
  }).catch((recording: unknown) => {
    services.logger.warn("A synced source's failed sync could not be recorded.", {
      datasourceId,
      error: recording,
    });
    return null;
  });
  if (recorded === null) await letGo(run, null, requests);
  if (discarded !== null) await removeCopy(work.folder, discarded).catch(() => undefined);
  // What is thrown says what was recorded, never a secret, and carries no cause that could.
  return cleaned;
}

/**
 * Asks the sync of a synced source that is waiting or running to stop.
 * It stops within a batch, keeping what it wrote; the next sync goes on
 * from there, or begins again where this one had closed its copy already
 * (`stopFinished`). Refused for a database, whose sync reads only its catalog.
 */
export async function stopCopySync(
  services: Services,
  datasourceId: string,
  syncJobKey: string,
): Promise<void> {
  const [source] = await services.db
    .select({ engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw new NoviError("not-found", "There is no such data source.");
  if (!services.syncedKinds.get(source.engine)) {
    throw new NoviError(
      "unsupported",
      "Only the sync of a data source Novi copies can be stopped. A database's sync reads only its list of tables.",
    );
  }
  const pending = await services.jobs.pending(services.db, syncJobKey);
  if (pending === null) return;
  await copyRow(services.db, datasourceId, services.clock.now());
  await services.db
    .update(syncedCopies)
    .set({ stopJobId: pending.id, updatedAt: services.clock.now() })
    .where(eq(syncedCopies.datasourceId, datasourceId));
}

/**
 * Starts a synced source's copy over, as an administrator asks: whatever
 * state the copy is in (missing, damaged, of another release, being
 * written), its working and published copies are let go and the next sync
 * reads the service from the beginning. A sync under way loses its claim
 * (it records and publishes nothing) and is asked to stop. Questions are
 * refused, saying a copy is being made, until it is published; the files
 * let go are removed once no run can still be reading them.
 */
export async function startCopyOver(
  services: Services,
  datasourceId: string,
  syncJobKey: string,
): Promise<void> {
  const [source] = await services.db
    .select({ engine: dataSources.engine })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw new NoviError("not-found", "There is no such data source.");
  if (!services.syncedKinds.get(source.engine)) {
    throw new NoviError(
      "unsupported",
      "Only a data source Novi copies has a copy to start over. A database is read where it is.",
    );
  }
  const now = services.clock.now();
  const pending = await services.jobs.pending(services.db, syncJobKey);
  await transaction(services.db, async (tx) => {
    await copyRow(tx, datasourceId, now);
    const [row] = await tx
      .select()
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, datasourceId))
      .for("update");
    if (!row) throw new NoviError("not-found", "There is no such data source.");
    const retiredAt = (await databaseNow(tx)).toISOString();
    await tx
      .update(syncedCopies)
      .set({
        // Pools on the copy before see a newer generation and let it go.
        generation: row.generation + 1,
        file: null,
        asOf: null,
        bytes: null,
        scope: null,
        marks: { version: 1, tables: {} },
        working: null,
        // No sync holds this claim: one under way writes nothing more.
        claim: `over-${token()}`,
        unendedPasses: 0,
        superseded: {
          version: 1,
          files: [
            ...row.superseded.files,
            ...(row.file === null ? [] : [{ file: row.file, at: retiredAt }]),
          ].slice(-1000),
        },
        // A stop asked of one that waits was of the copy let go: it makes the new one, due when it is.
        stopJobId: pending?.status === "running" ? pending.id : null,
        waitUntil: null,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "pending",
        syncStartedAt: null,
        syncProgress: null,
        lastSyncError: null,
      })
      .where(eq(dataSources.id, datasourceId));
    await advanceMetadataGeneration(services, tx, datasourceId);
  });
  await services.connections.invalidate(datasourceId);
  services.logger.info("A synced source's copy was started over.", { datasourceId });
}

/** A synced source's copy as administrators see it; null for a database. */
export async function copyState(
  services: Services,
  datasourceId: string,
  kind: SyncedKind | undefined,
): Promise<CopyState | null> {
  if (kind === undefined) return null;
  const [row] = await services.db
    .select()
    .from(syncedCopies)
    .where(eq(syncedCopies.datasourceId, datasourceId));
  if (!row) return { asOf: null, bytes: null, lastRun: null, stopping: false, waitUntil: null };
  let stopping = false;
  if (row.stopJobId !== null) {
    const [job] = await services.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, row.stopJobId), inArray(jobs.status, ["queued", "running"])));
    stopping = job !== undefined;
  }
  const now = services.clock.now();
  const run = row.lastRun;
  return {
    asOf: row.asOf?.toISOString() ?? null,
    bytes: row.bytes,
    lastRun:
      run === null
        ? null
        : {
            startedAt: run.startedAt,
            endedAt: run.endedAt,
            rows: run.rows,
            requests: run.requests,
            outcome: run.outcome,
            note: run.note ?? null,
          },
    stopping,
    waitUntil: row.waitUntil !== null && row.waitUntil > now ? row.waitUntil.toISOString() : null,
  };
}

/** The claim a working copy's file is named for (`work-<claim>.duckdb`), or null for another file. */
function claimOf(stem: string): string | null {
  const found = /^work-(.+)\.duckdb$/.exec(stem);
  return found?.[1] ?? null;
}

/**
 * When a copy's or working copy's file last changed, in milliseconds since
 * the epoch: the newest of the file, what DuckDB and Novi keep beside it
 * (its log, its declaration), and its temporary folder's files. A working
 * copy is written to its log until DuckDB folds the log in, and a rename
 * keeps a file's time, so the file's own time alone is not when it was
 * last written. Null when none of them is there.
 */
async function lastChanged(folder: string, stem: string): Promise<number | null> {
  const base = join(folder, stem);
  const paths = companions(base);
  for (const entry of await readdir(`${base}.tmp`).catch(() => [] as string[])) {
    paths.push(join(`${base}.tmp`, entry));
  }
  let newest: number | null = null;
  for (const path of paths) {
    const info = await stat(path).catch(() => null);
    if (info !== null) newest = Math.max(newest ?? 0, info.mtimeMs);
  }
  return newest;
}

/**
 * Removes what no question reads and no sync writes: copies superseded
 * longer ago than any run may still read them, working copies whose sync
 * let them go or never recorded them, and the folders of sources that are
 * gone. Every server runs it on the folder it has, and on its own disk's
 * where it writes its working copies there (`workPlace`); it touches nothing
 * in a folder that is not this installation's (`sync-folder.ts`).
 *
 * Each source's folder is listed first, and what to remove of it is
 * decided while its copy's row is held, from the row as it is then: a file
 * is removed only when the row names it nowhere (published, working, or
 * superseded within `supersededKeepMs`), a working copy only when the claim
 * its name carries is not the row's, and either only when it has not
 * changed for `supersededKeepMs` (`lastChanged`). A sync's every write to
 * the row holds it too, so no sync takes, adopts, or publishes a file
 * between the decision and the removal, and the list of superseded copies
 * written back is the one read under the hold.
 */
export async function tidyCopies(services: Services): Promise<void> {
  const root = services.config.syncDir;
  let folders: string[];
  try {
    folders = await readdir(root);
  } catch {
    return;
  }
  if (!(await ownsSyncFolder(services.db, root))) {
    if (folders.length > 0) {
      services.logger.warn(
        "The folder synced data sources keep their copies in is not this installation's; Novi removes nothing there.",
        { folder: root },
      );
    }
  } else await tidyFolders(services, root, folders, true);
  await tidyOwnDisk(services);
}

/** As `tidyCopies`, where this server writes its working copies on its own disk. */
async function tidyOwnDisk(services: Services): Promise<void> {
  const { syncWorkDir } = services.config;
  if (syncWorkDir === null) return;
  const root = join(syncWorkDir, await installationId(services.db));
  const folders = await readdir(root).catch(() => [] as string[]);
  if (folders.length > 0) await tidyFolders(services, root, folders, false);
}

/**
 * Tidies each source's folder of `folders`, as listed in `root`; with
 * `published`, the folder is the one published copies are kept in, whose
 * superseded ones the row lists.
 */
async function tidyFolders(
  services: Services,
  root: string,
  folders: readonly string[],
  published: boolean,
): Promise<void> {
  // Read after the listing: a source made since has no folder in it.
  const sources = new Set(
    (await services.db.select({ id: dataSources.id }).from(dataSources)).map((each) => each.id),
  );
  const keepMs = supersededKeepMs(services);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  for (const name of folders) {
    if (!uuid.test(name)) continue;
    const folder = join(root, name);
    if (!sources.has(name)) {
      await rm(folder, { recursive: true, force: true });
      continue;
    }
    const listed = await readdir(folder).catch(() => [] as string[]);
    const stems = new Set(listed.map((entry) => entry.replace(/\.(json|wal|tmp)$/, "")));
    await transaction(services.db, async (tx) => {
      const [row] = await tx
        .select()
        .from(syncedCopies)
        .where(eq(syncedCopies.datasourceId, name))
        .for("update");
      if (!row) return;
      // Superseded copies are stamped by the database's clock, and files timed by the server's.
      const retired = (await databaseNow(tx)).getTime() - keepMs;
      const kept = row.superseded.files.filter((entry) => Date.parse(entry.at) > retired);
      const now = services.clock.now().getTime();
      const named = new Set(
        [row.file, row.working?.file, ...kept.map((entry) => entry.file)].filter(
          (file): file is string => typeof file === "string",
        ),
      );
      for (const stem of stems) {
        if (named.has(stem)) continue;
        // A working copy of the claim the row holds: its sync may be writing it before recording it.
        const claim = claimOf(stem);
        if (claim !== null && claim === row.claim) continue;
        const changed = await lastChanged(folder, stem);
        if (changed === null || now - changed < keepMs) continue;
        await removeCopy(folder, stem);
      }
      if (published && kept.length !== row.superseded.files.length) {
        for (const entry of row.superseded.files) {
          if (!kept.includes(entry) && !named.has(entry.file)) await removeCopy(folder, entry.file);
        }
        await tx
          .update(syncedCopies)
          .set({ superseded: { version: 1, files: kept } })
          .where(eq(syncedCopies.datasourceId, name));
      }
    });
  }
}
