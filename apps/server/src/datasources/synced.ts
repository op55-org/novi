import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isOtherWorkingCopy,
  type PassEnd,
  readDeclaration,
  runPass,
  type SyncedKind,
  WorkingCopy,
  withoutSecrets,
} from "@novi/connectors";
import {
  type CopyState,
  type FormValue,
  isNoviError,
  type Json,
  NoviError,
  type SyncProgress,
  secretKeys,
} from "@novi/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type Executor, RELEASE, rowsOf } from "../db/database.ts";
import { dataSources, jobs, syncedCopies } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Services } from "../services.ts";
import { copyFolder, datasourceSecret } from "./connections.ts";
import { advanceMetadataGeneration } from "./metadata.ts";
import { SYNC_JOB_TIMEOUT_MS, SYNC_ROUND_MS } from "./sync.ts";
import { claimSyncFolder, ownsSyncFolder } from "./sync-folder.ts";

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
 *   to the source's sync state (`held`). A sync that lost its claim to
 *   another writes nothing, publishes nothing, and starts no metadata sync.
 * - **A working copy belongs to one claim**: its file is named for the
 *   claim (`work-<claim>.duckdb`), so two syncs never write one file. A sync
 *   goes on with the working copy of the one before only if that one let
 *   its claim go (it ended, and closed the file first): it renames the file
 *   to its own name in the transaction that takes the claim. A working copy
 *   whose sync never let go (its server died or stalled, and may still be
 *   writing it) is never touched; the new sync begins its own from the
 *   published copy, and the abandoned file is removed by `tidyCopies`.
 * - **A published copy is never written.** Publishing renames the working
 *   copy to a new name while the copy's row is held, after checking the
 *   claim and the sync's signal; nothing opens a published copy but to read.
 * - **Passes.** A pass reads for at most `COPY_PASS_MS`, and the next, queued
 *   within a minute, goes on from the last batch written. A sync the server
 *   stopped goes on the same way. One an administrator stopped goes on with
 *   the next sync. One the service asked to wait goes on once the wait is
 *   over (`wait_until`, at most a day away).
 * - **A round ends unfinished** (status `unfinished`) when it began more
 *   than `SYNC_ROUND_MS` ago by the application database's clock, or a
 *   pass wrote nothing: its working copy is discarded, questions read the
 *   copy before, and the next sync begins again from that copy, as the
 *   metadata sync does.
 * - **A working copy is bounded**: by the source's largest copy
 *   (`copy_limit_gb`, `DEFAULT_COPY_LIMIT_GB`) and by the disk's free space
 *   (`MIN_FREE_BYTES`, `MIN_FREE_SHARE`), checked between batches; past
 *   either the sync fails saying so, and its working copy is discarded.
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
 *   is replaced.
 * - **Every server must see the same folder** (`NOVI_SYNC_DIR`), and the
 *   folder belongs to one installation (`sync-folder.ts`). A sync that
 *   cannot find the published copy it would build on refuses, saying so,
 *   rather than reading the whole service again on each server.
 * - **Every failure after a sync begins is recorded** (`fail`), with the
 *   form's secrets taken out of its words.
 * - Copies no longer published are removed once no run can still be
 *   reading them (`tidyCopies`); a source's folder goes with the source.
 */

/** How long one pass of a copy's sync reads before it stops and leaves the rest to the next. */
export const COPY_PASS_MS = 10 * 60_000;

/** How often a pass writes where it has got and looks whether it was asked to stop. */
const PROGRESS_EVERY_MS = 1_000;

/** The largest a source's copy may grow while a sync writes it, unless its administrator sets another. */
export const DEFAULT_COPY_LIMIT_GB = 20;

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

/**
 * JSON text with every object's keys in order. A scope is read back from a
 * `jsonb` column, which keeps an object's keys in an order of its own, so
 * two scopes are compared by this, never by their text as written.
 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, each]) => each !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Whether two scopes are the same, whatever order their keys are in. */
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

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

const notHere = () =>
  new NoviError(
    "datasource-unavailable",
    "This data source's copy is not on this server's disk. Every Novi server that shares the application database must share the folder synced data sources keep their copies in (NOVI_SYNC_DIR); ask whoever runs Novi. Once they do, sync now; to make the copy again from the service, start the copy over.",
  );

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

/** The values of a form's secrets in `config`, to take out of anything kept or shown. */
function secretsIn(kind: SyncedKind, config: FormValue): string[] {
  return secretKeys(kind.form).flatMap((key) => {
    const value = config[key];
    return typeof value === "string" ? [value] : [];
  });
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

/** The application database's clock. */
async function databaseNow(executor: Executor): Promise<Date> {
  const [row] = rowsOf(await executor.execute(sql`select now()::text as now`));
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

/** Clears an administrator's stop only if it was this job's, so a stop meant for another stays. */
const clearStopOf = (jobId: string) =>
  sql`case when ${syncedCopies.stopJobId} = ${jobId}::uuid then null else ${syncedCopies.stopJobId} end`;

type Working = NonNullable<typeof syncedCopies.$inferSelect.working>;

/** What a sync has, once it holds the claim. */
interface Taken {
  row: typeof syncedCopies.$inferSelect;
  /** The working copy it goes on with (renamed to its own name), or null to begin one. */
  working: Working | null;
  /** The application database's clock when it took the claim. */
  databaseNow: Date;
}

/**
 * Takes the copy's claim for a sync, in one transaction with marking the
 * source's sync running: a working copy whose sync let its claim go is
 * renamed to this claim's and gone on with (if begun for the same scope);
 * one whose sync still holds a claim is left alone.
 */
async function takeClaim(
  services: Services,
  datasourceId: string,
  claim: string,
  scope: Json,
  began: Date,
): Promise<Taken> {
  const folder = copyFolder(services.config.syncDir, datasourceId);
  return transaction(services.db, async (tx) => {
    await copyRow(tx, datasourceId, began);
    const [row] = await tx
      .select()
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, datasourceId))
      .for("update");
    if (!row) throw new NoviError("not-found", "There is no such data source.");
    const now = await databaseNow(tx);
    let working: Working | null = null;
    const before = row.working;
    if (before !== null && row.claim === null && same(before.scope, scope)) {
      const mine = workingFile(claim);
      await renameWorking(folder, before.file, mine);
      working = { ...before, file: mine };
    }
    await tx
      .update(syncedCopies)
      .set({ claim, working, updatedAt: began })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({ syncStatus: "running", syncStartedAt: began })
      .where(eq(dataSources.id, datasourceId));
    return { row: { ...row, claim, working }, working, databaseNow: now };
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
 * module comment. Returns whether it published a copy; a failure is
 * recorded on the source (while the sync holds its claim) and thrown, so
 * the job is tried again.
 */
export async function syncCopy(
  services: Services,
  datasourceId: string,
  options: { jobId: string; signal: AbortSignal; budgetMs?: number },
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
  const secrets = secretsIn(kind, config);
  const scope: Json = kind.scope(config);
  const claim = token();
  const began = services.clock.now();
  const folder = copyFolder(services.config.syncDir, datasourceId);
  const taken = await takeClaim(services, datasourceId, claim, scope, began);
  const run = {
    services,
    datasourceId,
    claim,
    jobId: options.jobId,
    began,
    secrets,
    folder,
  };
  let rows = 0;
  let requests = 0;
  try {
    return await syncHeld(run, kind, config, scope, taken, options, (counts) => {
      rows = counts.rows;
      requests = counts.requests;
    });
  } catch (error) {
    const failure: Failure =
      error instanceof SyncFailure ? error.failure : { error, discard: false };
    throw await fail(run, rows, requests, failure);
  }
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
  began: Date;
  secrets: string[];
  folder: string;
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
  const { services, datasourceId, claim, folder } = run;
  const row = taken.row;
  await claimSyncFolder(services.db, services.config.syncDir);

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
      throw notHere();
    }
    const read = readDeclaration(text);
    switch (read.kind) {
      case "ok":
        if (!startOver) base = { file, declaration: read.declaration, marks: row.marks.tables };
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

  // The working copy of this round: gone on with, unless what it was begun for has changed.
  let working = taken.working;
  if (working !== null && !same(working.scope, scope)) {
    await removeCopy(folder, working.file);
    working = null;
  }
  if (working !== null && !(await exists(join(folder, working.file)))) working = null;
  const begin = async (): Promise<Working> => {
    const fresh: Working = {
      version: 1,
      file: workingFile(claim),
      scope,
      startedAt: run.began.toISOString(),
      roundStartedAt: taken.databaseNow.toISOString(),
      requests: 0,
    };
    await removeCopy(folder, fresh.file);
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

  const open = (file: string) =>
    WorkingCopy.open({
      file: join(folder, file),
      base,
      tempDirectory: join(folder, `${file}.tmp`),
    });
  let copy: WorkingCopy;
  try {
    copy = await open(working.file);
  } catch (error) {
    // Of another release, or still held (it should not be: its sync let it go): begin anew.
    if (!(isOtherWorkingCopy(error) || (isNoviError(error) && error.code === "unavailable"))) {
      throw error;
    }
    await removeCopy(folder, working.file);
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
  const limitBytes = await copyLimitBytes(services, datasourceId);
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
    copy.close();
  };

  let end: PassEnd;
  let connection: Awaited<ReturnType<SyncedKind["connect"]>>;
  try {
    connection = await kind.connect(
      config,
      services.connections.service({
        onRequest: () => counted({ rows: copy.rows, requests: ++requests }),
      }),
    );
  } catch (error) {
    await closeAll();
    throw error;
  }
  try {
    end = await runPass({
      connection,
      copy,
      signal,
      until: Date.now() + (options.budgetMs ?? COPY_PASS_MS),
      progress: (progress) => {
        latest = progress;
        counted({ rows: progress.rows, requests });
      },
      check: () => checkRoom(folder, ours.file, limitBytes),
    });
  } catch (error) {
    await closeAll();
    await connection.close().catch(() => undefined);
    // A sync that lost its claim stops however its pull ended, and records nothing.
    if (stop.signal.aborted && stop.signal.reason === lostReason) return lost(run);
    throw new SyncFailure({ error, discard: discards(error) });
  }
  await unwatch();
  await connection.close().catch(() => undefined);
  counted({ rows: end.rows, requests });
  if (stop.signal.aborted && isNoviError(stop.signal.reason) && stop.signal.reason === lostReason) {
    copy.close();
    return lost(run);
  }
  const now = services.clock.now();
  const record = (outcome: "published" | "stopped" | "waiting") => ({
    version: 1 as const,
    startedAt: run.began.toISOString(),
    endedAt: now.toISOString(),
    rows: end.rows,
    requests,
    outcome,
    ...(note ? { note } : {}),
  });

  if (!end.finished) {
    copy.close();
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
    const requested = end.stoppedBy === "stopped" && stop.signal.aborted;
    const waitUntil =
      end.stoppedBy === "throttled" ? new Date(now.getTime() + (end.retryAfterMs ?? 60_000)) : null;
    const recorded = await held(services, datasourceId, claim, async (tx) => {
      await tx
        .update(syncedCopies)
        .set({
          working: { ...ours, requests: ours.requests + requests },
          lastRun: record(end.stoppedBy === "throttled" ? "waiting" : "stopped"),
          waitUntil,
          stopJobId: clearStopOf(options.jobId),
          claim: null,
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
    if (recorded === null) return lost(run);
    services.logger.info("A synced source's sync stopped before it read everything.", {
      datasourceId,
      stoppedBy: requested ? "requested" : end.stoppedBy,
      rowCount: end.rows,
      requests,
    });
    return "unfinished";
  }

  // Finished: the working copy becomes the next generation, if this sync still holds the claim
  // and its job is still its own.
  if (signal.aborted) {
    copy.close();
    return letGo(run, ours, requests, row.asOf);
  }
  const marks = copy.marks();
  const declaration = { ...(await copy.finish()), release: RELEASE };
  const generation = row.generation + 1;
  // A name that says nothing: SQL on the copy can read its file's path (docs/architecture.md).
  const file = `copy-${token()}.duckdb`;
  const from = join(folder, ours.file);
  const to = join(folder, file);
  let bytes = 0;
  let published: boolean;
  try {
    published =
      (await held(services, datasourceId, claim, async (tx, current) => {
        // A sync whose job was taken from it (its signal aborted) publishes nothing.
        if (signal.aborted || current.generation !== row.generation) return false;
        // Renamed while the row is held; safe to run again if the transaction is.
        if (await exists(from)) await rename(from, to);
        await writeFile(`${to}.json`, JSON.stringify(declaration));
        bytes = (await stat(to)).size;
        await tx
          .update(syncedCopies)
          .set({
            generation,
            file,
            asOf: new Date(ours.startedAt),
            bytes,
            scope,
            marks: { version: 1, tables: marks },
            working: null,
            claim: null,
            superseded: {
              version: 1,
              files: [
                ...current.superseded.files,
                ...(current.file === null ? [] : [{ file: current.file, at: now.toISOString() }]),
              ].slice(-1000),
            },
            lastRun: { ...record("published"), requests: ours.requests + requests },
            stopJobId: clearStopOf(options.jobId),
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
        await advanceMetadataGeneration(tx, datasourceId);
        return true;
      })) === true;
  } catch (error) {
    // Not published: the file goes back to its working name, for this sync's record to name.
    if ((await exists(to)) && !(await exists(from))) await rename(to, from).catch(() => undefined);
    await rm(`${to}.json`, { force: true }).catch(() => undefined);
    throw error;
  }
  if (!published) {
    if ((await exists(to)) && !(await exists(from))) await rename(to, from).catch(() => undefined);
    await rm(`${to}.json`, { force: true }).catch(() => undefined);
    return letGo(run, ours, requests, row.asOf);
  }
  await services.connections.invalidate(datasourceId);
  services.logger.info("Published a synced source's copy.", {
    datasourceId,
    generation,
    rowCount: end.rows,
    requests: ours.requests + requests,
    bytes,
  });
  return "published";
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
 * A finished sync that may not publish (its job was taken from it, or its
 * server is stopping): if it still holds the claim, it lets it go, keeping
 * its working copy for the next sync; otherwise it records nothing.
 */
async function letGo(
  run: Run,
  working: Working,
  requests: number,
  asOf: Date | null,
): Promise<CopyOutcome> {
  const { services, datasourceId } = run;
  const now = services.clock.now();
  const recorded = await held(services, datasourceId, run.claim, async (tx) => {
    await tx
      .update(syncedCopies)
      .set({
        working: { ...working, requests: working.requests + requests },
        claim: null,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await tx
      .update(dataSources)
      .set({
        syncStatus: "incomplete",
        lastSyncError: `The sync was stopped before it could publish. ${asOf === null ? "There is no copy to read yet." : "Questions read the copy before."} The next sync goes on.`,
      })
      .where(eq(dataSources.id, datasourceId));
    return true;
  }).catch(() => null);
  return recorded === null ? lost(run) : "unfinished";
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

/** Bytes a working copy takes: its file, its log, and its temporary folder's files. */
async function workingBytes(folder: string, file: string): Promise<number> {
  let total = 0;
  for (const path of [join(folder, file), join(folder, `${file}.wal`)]) {
    total += (await stat(path).catch(() => null))?.size ?? 0;
  }
  const temporary = join(folder, `${file}.tmp`);
  for (const entry of await readdir(temporary).catch(() => [] as string[])) {
    total += (await stat(join(temporary, entry)).catch(() => null))?.size ?? 0;
  }
  return total;
}

/**
 * Between batches: refuses to go on when the working copy has grown past
 * the source's largest copy, or the disk it is on is nearly full.
 */
async function checkRoom(folder: string, file: string, limitBytes: number): Promise<void> {
  const discard = { details: { discardWorking: true } };
  const size = await workingBytes(folder, file);
  if (size > limitBytes) {
    throw new NoviError(
      "datasource-unavailable",
      `The sync stopped: the copy it was making grew past this data source's largest copy (${Math.round(limitBytes / 1024 ** 3)} GB). Raise it in the source's advanced options, or read less of the service. The copy before is kept.`,
      discard,
    );
  }
  const disk = await statfs(folder);
  const free = Number(disk.bavail) * Number(disk.bsize);
  const total = Number(disk.blocks) * Number(disk.bsize);
  if (free < Math.max(MIN_FREE_BYTES, total * MIN_FREE_SHARE)) {
    throw new NoviError(
      "datasource-unavailable",
      "The sync stopped: the disk Novi keeps copies on is nearly full. Free some space there, or give NOVI_SYNC_DIR a larger disk; the copy before is kept.",
      discard,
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
  const { services, datasourceId, claim, folder } = run;
  const now = services.clock.now();
  const recorded = await held(services, datasourceId, claim, async (tx) => {
    await tx
      .update(syncedCopies)
      .set({
        working: null,
        claim: null,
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
  if (recorded === null) return lost(run);
  await removeCopy(folder, working.file);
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
  const { services, datasourceId, claim, folder } = run;
  const { error } = failure;
  const now = services.clock.now();
  const message = withoutSecrets(
    isNoviError(error)
      ? error.message
      : "The sync failed unexpectedly; the server log has details.",
    run.secrets,
  );
  if (!isNoviError(error)) {
    services.logger.warn("A synced source's sync failed.", { datasourceId, error });
  }
  let discarded: string | null = null;
  const recorded = await held(services, datasourceId, claim, async (tx, current) => {
    const working = current.working;
    if (failure.discard && working !== null) discarded = working.file;
    await tx
      .update(syncedCopies)
      .set({
        working:
          working === null || failure.discard
            ? null
            : { ...working, requests: working.requests + requests },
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
  if (recorded === null) lost(run);
  if (discarded !== null) await removeCopy(folder, discarded).catch(() => undefined);
  if (!isNoviError(error)) return error;
  // What is thrown says what was recorded, never a secret.
  return message === error.message ? error : new NoviError(error.code, message, { cause: error });
}

/**
 * Asks the sync of a synced source that is waiting or running to stop.
 * It stops within a batch, keeping what it wrote; the next sync goes on
 * from there. Refused for a database, whose sync reads only its catalog.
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
        superseded: {
          version: 1,
          files: [
            ...row.superseded.files,
            ...(row.file === null ? [] : [{ file: row.file, at: now.toISOString() }]),
          ].slice(-1000),
        },
        stopJobId: pending?.status === "running" ? pending.id : row.stopJobId,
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
    await advanceMetadataGeneration(tx, datasourceId);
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

/**
 * Removes what no question reads and no sync writes: copies superseded
 * longer ago than any run may still read them, working copies no sync
 * records (old enough that no sync is about to), and the folders of sources
 * that are gone. Every server runs it on the folder it has; on a shared
 * folder they agree, as each acts only on what the database says is no
 * longer used. It touches nothing in a folder that is not this
 * installation's (`sync-folder.ts`).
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
    return;
  }
  const rows = await services.db.select().from(syncedCopies);
  const byId = new Map(rows.map((row) => [row.datasourceId, row]));
  const sources = new Set(
    (await services.db.select({ id: dataSources.id }).from(dataSources)).map((each) => each.id),
  );
  const keepMs = supersededKeepMs(services);
  const now = services.clock.now().getTime();
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  for (const name of folders) {
    if (!uuid.test(name)) continue;
    const folder = join(root, name);
    if (!sources.has(name)) {
      await rm(folder, { recursive: true, force: true });
      continue;
    }
    const row = byId.get(name);
    if (!row) continue;
    const kept = row.superseded.files.filter((entry) => now - Date.parse(entry.at) < keepMs);
    const live = new Set(
      [row.file, row.working?.file, ...kept.map((entry) => entry.file)].filter(
        (file): file is string => typeof file === "string",
      ),
    );
    for (const entry of await readdir(folder)) {
      const stem = entry.replace(/\.(json|wal|tmp)$/, "");
      if (live.has(stem)) continue;
      // A file no row names that is new may belong to a sync about to record it.
      const info = await stat(join(folder, entry)).catch(() => null);
      if (info === null || now - info.mtimeMs < keepMs) continue;
      await rm(join(folder, entry), { recursive: true, force: true });
    }
    if (kept.length !== row.superseded.files.length) {
      for (const entry of row.superseded.files) {
        if (!kept.includes(entry)) await removeCopy(folder, entry.file);
      }
      await services.db
        .update(syncedCopies)
        .set({ superseded: { version: 1, files: kept } })
        .where(eq(syncedCopies.datasourceId, name));
    }
  }
}
