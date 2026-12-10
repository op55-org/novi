import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type PassEnd,
  parseDeclaration,
  runPass,
  type SyncedKind,
  WorkingCopy,
} from "@novi/connectors";
import {
  type CopyState,
  type FormValue,
  isNoviError,
  type Json,
  NoviError,
  type SyncProgress,
} from "@novi/core";
import { and, eq, inArray } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { dataSources, jobs, syncedCopies } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Services } from "../services.ts";
import { copyFolder, datasourceSecret } from "./connections.ts";
import { advanceMetadataGeneration } from "./metadata.ts";
import { SYNC_JOB_TIMEOUT_MS } from "./sync.ts";

/**
 * The copy of a synced source: reading its service into a working copy and
 * publishing it, as the first step of the source's `sync` job (the second
 * reads the published copy's tables, as for any database).
 *
 * - **One sync at a time for a source**, all servers together: the job's
 *   key keeps one queued or running, and its lease passes it on when a
 *   server dies. A working copy is published only by the sync that began it
 *   (the row is held and compared), so a sync that lost its lease and runs
 *   on publishes nothing.
 * - **Passes.** A pass reads for at most `COPY_PASS_MS`, and the next, queued
 *   within a minute, goes on from the last batch written. A sync the server
 *   stopped goes on the same way. One an administrator stopped goes on with
 *   the next sync. One the service asked to wait goes on once the wait is
 *   over (`wait_until`).
 * - **The copy's data is as old as its round's first pass** (`as_of`): the
 *   earliest moment anything in it was read.
 * - **A copy is published whole**: the working copy is finished and renamed
 *   into place, its declaration written beside it, and then, in one
 *   transaction, it becomes the generation questions read and the source's
 *   metadata generation rises, so no result kept from the copy before is
 *   served as this one's. Pools open on the new copy at their next lease;
 *   runs in flight finish on the copy they began on.
 * - **The copy starts over** when what its data depends on changes (the
 *   kind's `scope`: another organization, other projects), not when a
 *   token is replaced.
 * - **Every server must see the same folder** (`NOVI_SYNC_DIR`). A sync
 *   that cannot find the published copy it would build on refuses, saying
 *   so, rather than reading the whole service again on each server.
 * - Copies no longer published are removed once no run can still be
 *   reading them (`tidyCopies`); a source's folder goes with the source.
 */

/** How long one pass of a copy's sync reads before it stops and leaves the rest to the next. */
export const COPY_PASS_MS = 10 * 60_000;

/** How often a pass writes where it has got and looks whether it was asked to stop. */
const PROGRESS_EVERY_MS = 1_000;

/**
 * How long a copy no longer published is kept: the longest a run, a
 * download, or a sync may go on reading the copy it began on, and a minute.
 */
export function supersededKeepMs(services: Pick<Services, "pipeline">): number {
  const limits = services.pipeline.limits;
  return Math.max(limits.timeoutMs, limits.downloadTimeoutMs, SYNC_JOB_TIMEOUT_MS) + 60_000;
}

/** How a copy's sync ended: a new copy published, or not (stopped, waiting, or out of time). */
export type CopyOutcome = "published" | "unfinished";

const token = () => randomBytes(6).toString("hex");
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

/** Removes a copy's or working copy's file and what DuckDB and Novi keep beside it. */
async function removeCopy(folder: string, file: string): Promise<void> {
  const base = join(folder, file);
  await Promise.all(
    [base, `${base}.json`, `${base}.wal`, `${base}.tmp`].map((path) =>
      rm(path, { recursive: true, force: true }),
    ),
  );
}

const notHere = () =>
  new NoviError(
    "datasource-unavailable",
    "This data source's copy is not on this server's disk. Every Novi server that shares the application database must share the folder synced data sources keep their copies in (NOVI_SYNC_DIR); ask whoever runs Novi.",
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

/**
 * One pass of a synced source's copy, as the job `jobId` runs it: see the
 * module comment. Returns whether it published a copy; a failure is
 * recorded on the source and thrown, so the job is tried again.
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
  const began = services.clock.now();
  const row = await copyRow(services.db, datasourceId, began);
  await services.db
    .update(dataSources)
    .set({ syncStatus: "running", syncStartedAt: began })
    .where(eq(dataSources.id, datasourceId));

  const folder = copyFolder(services.config.syncDir, datasourceId);
  const config = configOf(services, source);
  const scope: Json = kind.scope(config);
  const startOver = row.file === null || !same(row.scope, scope);

  let base: {
    file: string;
    declaration: ReturnType<typeof parseDeclaration>;
    marks: Record<string, Json>;
  } | null = null;
  if (row.file !== null) {
    // A server that cannot see the copy questions read is not sharing the folder: it refuses,
    // even to start the copy over, so it never publishes a copy the other servers cannot see.
    const file = join(folder, row.file);
    let text: string;
    try {
      text = await readFile(`${file}.json`, "utf8");
    } catch {
      throw await fail(services, datasourceId, began, 0, 0, notHere());
    }
    if (!startOver) {
      base = { file, declaration: parseDeclaration(text), marks: row.marks.tables };
    }
  }
  await mkdir(folder, { recursive: true, mode: 0o700 });

  // The working copy of this round: gone on with, unless what it was begun for has changed.
  let working = row.working;
  if (
    working !== null &&
    (!same(working.scope, scope) || !(await exists(join(folder, working.file))))
  ) {
    await removeCopy(folder, working.file);
    working = null;
  }
  const begin = async () => {
    const fresh = {
      version: 1 as const,
      file: `work-${token()}.duckdb`,
      scope,
      startedAt: began.toISOString(),
      requests: 0,
    };
    await services.db
      .update(syncedCopies)
      .set({ working: fresh, updatedAt: services.clock.now() })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    return fresh;
  };
  if (working === null) working = await begin();

  let copy: WorkingCopy;
  try {
    copy = await WorkingCopy.open({
      file: join(folder, working.file),
      base,
      tempDirectory: join(folder, `${working.file}.tmp`),
    });
  } catch (error) {
    // Still held by a sync that lost its lease and runs on: this one begins its own.
    if (!(isNoviError(error) && error.code === "unavailable")) throw error;
    working = await begin();
    copy = await WorkingCopy.open({
      file: join(folder, working.file),
      base,
      tempDirectory: join(folder, `${working.file}.tmp`),
    });
  }
  const held = working;

  let requests = 0;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  let latest: { table: string | null; tablesRead: number; rows: number } = {
    table: null,
    tablesRead: 0,
    rows: copy.rows,
  };
  // Where the pass has got, written as it goes, and whether an administrator asked it to stop.
  let watching = true;
  let tick: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    tick = tick
      .then(async () => {
        if (!watching) return;
        const [state] = await services.db
          .select({ stopJobId: syncedCopies.stopJobId })
          .from(syncedCopies)
          .where(eq(syncedCopies.datasourceId, datasourceId));
        if (state?.stopJobId === options.jobId) stop.abort();
        if (!watching) return;
        await services.db
          .update(dataSources)
          .set({ syncProgress: progressOf(latest, "time-limit") })
          .where(eq(dataSources.id, datasourceId));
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

  let end: PassEnd;
  const connection = await kind
    .connect(config, services.connections.service({ onRequest: () => requests++ }))
    .catch(async (error: unknown) => {
      await unwatch();
      copy.close();
      throw await fail(services, datasourceId, began, copy.rows, requests, error, held);
    });
  try {
    end = await runPass({
      connection,
      copy,
      signal,
      until: Date.now() + (options.budgetMs ?? COPY_PASS_MS),
      progress: (progress) => {
        latest = progress;
      },
    });
  } catch (error) {
    await unwatch();
    copy.close();
    await connection.close().catch(() => undefined);
    throw await fail(services, datasourceId, began, copy.rows, requests, error, held);
  }
  await unwatch();
  await connection.close().catch(() => undefined);
  const now = services.clock.now();
  const run = (outcome: "published" | "stopped" | "waiting") => ({
    version: 1 as const,
    startedAt: began.toISOString(),
    endedAt: now.toISOString(),
    rows: end.rows,
    requests,
    outcome,
  });

  if (!end.finished) {
    copy.close();
    const requested = end.stoppedBy === "stopped" && stop.signal.aborted;
    const waitUntil =
      end.stoppedBy === "throttled" ? new Date(now.getTime() + (end.retryAfterMs ?? 60_000)) : null;
    await services.db
      .update(syncedCopies)
      .set({
        working: { ...held, requests: held.requests + requests },
        lastRun: run(end.stoppedBy === "throttled" ? "waiting" : "stopped"),
        waitUntil,
        stopJobId: null,
        updatedAt: now,
      })
      .where(eq(syncedCopies.datasourceId, datasourceId));
    await services.db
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
    services.logger.info("A synced source's sync stopped before it read everything.", {
      datasourceId,
      stoppedBy: requested ? "requested" : end.stoppedBy,
      rows: end.rows,
      requests,
    });
    return "unfinished";
  }

  // Finished: the working copy becomes the next generation, if it is still this sync's.
  const marks = copy.marks();
  let declaration: Awaited<ReturnType<WorkingCopy["finish"]>>;
  try {
    declaration = await copy.finish();
  } catch (error) {
    copy.close();
    throw await fail(services, datasourceId, began, end.rows, requests, error, held);
  }
  const generation = row.generation + 1;
  const file = `copy-${generation}-${token()}.duckdb`;
  await rename(join(folder, held.file), join(folder, file));
  await writeFile(join(folder, `${file}.json`), JSON.stringify(declaration));
  await rm(join(folder, `${held.file}.tmp`), { recursive: true, force: true });
  const bytes = (await stat(join(folder, file))).size;
  const published = await transaction(services.db, async (tx) => {
    const [current] = await tx
      .select()
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, datasourceId))
      .for("update");
    if (!current || current.working?.file !== held.file || current.generation !== row.generation) {
      return false;
    }
    await tx
      .update(syncedCopies)
      .set({
        generation,
        file,
        asOf: new Date(held.startedAt),
        bytes,
        scope,
        marks: { version: 1, tables: marks },
        working: null,
        superseded: {
          version: 1,
          files: [
            ...current.superseded.files,
            ...(current.file === null ? [] : [{ file: current.file, at: now.toISOString() }]),
          ].slice(-1000),
        },
        lastRun: { ...run("published"), requests: held.requests + requests },
        stopJobId: null,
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
  });
  if (!published) {
    // Another sync took this round over while this one was stalled: its copy is not published.
    await removeCopy(folder, file);
    services.logger.warn("A synced source's copy was not published: another sync took it over.", {
      datasourceId,
    });
    return "unfinished";
  }
  await services.connections.invalidate(datasourceId);
  services.logger.info("Published a synced source's copy.", {
    datasourceId,
    generation,
    rows: end.rows,
    requests: held.requests + requests,
    bytes,
  });
  return "published";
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

/** Records a failed pass on the source and returns the error to throw. */
async function fail(
  services: Services,
  datasourceId: string,
  began: Date,
  rows: number,
  requests: number,
  error: unknown,
  working?: { version: 1; file: string; scope: Json; startedAt: string; requests: number },
): Promise<unknown> {
  const now = services.clock.now();
  const message = isNoviError(error)
    ? error.message
    : "The sync failed unexpectedly; the server log has details.";
  if (!isNoviError(error)) {
    services.logger.warn("A synced source's sync failed.", { datasourceId, error });
  }
  await services.db
    .update(syncedCopies)
    .set({
      ...(working ? { working: { ...working, requests: working.requests + requests } } : {}),
      lastRun: {
        version: 1,
        startedAt: began.toISOString(),
        endedAt: now.toISOString(),
        rows,
        requests,
        outcome: "failed",
      },
      stopJobId: null,
      updatedAt: now,
    })
    .where(eq(syncedCopies.datasourceId, datasourceId));
  await services.db
    .update(dataSources)
    .set({ syncStatus: "failed", lastSyncError: message, syncProgress: null })
    .where(eq(dataSources.id, datasourceId));
  return error;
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
          },
    stopping,
    waitUntil: row.waitUntil !== null && row.waitUntil > now ? row.waitUntil.toISOString() : null,
  };
}

/**
 * Removes what no question reads and no sync writes: copies superseded
 * longer ago than any run may still read them, working copies no sync
 * records, and the folders of sources that are gone. Every server runs it
 * on the folder it has; on a shared folder they agree, as each acts only on
 * what the database says is no longer used.
 */
export async function tidyCopies(services: Services): Promise<void> {
  const root = services.config.syncDir;
  let folders: string[];
  try {
    folders = await readdir(root);
  } catch {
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
