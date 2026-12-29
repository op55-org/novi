import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_CACHE_TTL_SECONDS,
  fileProblem,
  NoviError,
  newId,
  UPLOAD_PART_BYTES,
  type UploadStatus,
  uploadSize,
} from "@novi/core";
import { and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { managedTable, requireUpload } from "../access/uploads.ts";
import { claimSyncFolder, ownsSyncFolder, syncFolderId } from "../datasources/sync-folder.ts";
import type { Executor } from "../db/database.ts";
import { DB_NOW, interval } from "../db/now.ts";
import { dataSources, syncedCopies, uploadSettings, uploads } from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { readBody, requestSize } from "../http/body.ts";
import type { UserSubject } from "../identity/subject.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Services } from "../services.ts";

/** A single file's reservation, before or after confirmation. */
export type Upload = typeof uploads.$inferSelect;
/** The database clock keeps expiration the same on all servers. */
export const expires = sql`${DB_NOW} + ${interval(3600000)}`;
const root = (services: Services) => join(services.config.syncDir, "uploads");
const folder = (services: Services, id: string) => join(root(services), id);
/** Only generated ids are used on disk. */
export const filePath = (services: Services, id: string) => join(folder(services, id), "data");
/** What the first preview found of the file, for the next ones. No value of it, and it can go at any time. */
export const factsPath = (services: Services, id: string) => join(folder(services, id), "facts");
const temporary = (services: Services, id: string) => join(folder(services, id), newId());
const live = or(
  inArray(uploads.stage, ["reading", "published", "done"]),
  gt(uploads.expiresAt, DB_NOW),
);
const partSize = (size: number, index: number) =>
  Math.max(0, Math.min(UPLOAD_PART_BYTES, size - index * UPLOAD_PART_BYTES));
/** Total of complete parts, including those past a gap. */
export const received = (row: Upload) =>
  row.parts.reduce((sum, i) => sum + partSize(row.size, i), 0);
/** An upload is for the sender alone, even among administrators. */
export async function own(db: Executor, user: UserSubject, id: string, lock = false) {
  const query = db
    .select()
    .from(uploads)
    .where(and(eq(uploads.userId, user.userId), eq(uploads.id, id), live));
  const [row] = await (lock ? query.for("update") : query);
  if (!row)
    throw new NoviError(
      "not-found",
      "This upload is unavailable or has expired. Choose the file again.",
    );
  return row;
}

/** Serialize reservations and changes to the installation's upload source. */
export async function holdUploads(tx: Executor) {
  const [row] = await tx
    .select()
    .from(uploadSettings)
    .where(eq(uploadSettings.id, 1))
    .for("update");
  if (!row) throw new NoviError("internal", "The upload settings are missing.");
  return row;
}

/** Made on first use, under holdUploads. A grant to send files gives no grant to read them. */
export async function ensureSource(
  services: Services,
  tx: Executor,
  user: UserSubject,
  source: string | null,
) {
  if (source) return source;
  const kind = services.syncedKinds.list().find((k) => k.managedFiles);
  if (!kind) throw new NoviError("unsupported", "This server cannot read uploaded files.");
  const id = newId(),
    now = services.clock.now();
  const inserted = await tx
    .insert(dataSources)
    .values({
      id,
      name: kind.displayName,
      engine: kind.id,
      timeZone: (await readInstanceSettings(tx)).reportTimeZone,
      settings: {},
      secrets: {},
      createdBy: user.userId,
      createdAt: now,
      updatedAt: now,
      syncIntervalMinutes: kind.limits.defaultIntervalMinutes,
      profiling: false,
      cacheTtlSeconds: DEFAULT_CACHE_TTL_SECONDS,
    })
    .onConflictDoNothing()
    .returning({ id: dataSources.id });
  if (!inserted.length)
    throw new NoviError(
      "conflict",
      `Ask an administrator to rename the existing data source called ${kind.displayName}.`,
    );
  await tx.update(uploadSettings).set({ source: id }).where(eq(uploadSettings.id, 1));
  return id;
}

/** Count declared bytes as soon as space is reserved. A publish checks the final copy too. */
export async function checkSpace(tx: Executor, limit: number, bytes: number) {
  const [row] = await tx
    .select({ size: sql<string>`coalesce(sum(${uploads.size}),0)` })
    .from(uploads)
    .where(and(live, inArray(uploads.stage, ["sending", "ready", "reading", "published", "done"])));
  if (Number(row?.size ?? 0) + bytes > limit)
    throw new NoviError(
      "invalid-request",
      `Uploaded files and their copy can use at most ${uploadSize(limit)} together. Remove files or ask the operator to raise the total limit.`,
      { details: { discardWorking: true, tooLarge: true } },
    );
}

/** Reserve the file and the revision its corrections will change. */
export async function begin(
  services: Services,
  user: UserSubject,
  body: { fileName: string; size: number; target?: UploadStatus["target"] | undefined },
) {
  await requireUpload(services.db, user);
  const problem = fileProblem(body.fileName, body.size, services.config.uploads.fileBytes);
  if (problem) throw new NoviError("invalid-request", problem);
  // This only starts a draft. The sender's authority and the table
  // revision are checked again at review, confirmation and publication.
  const target = body.target ? await managedTable(services.db, user, body.target.id) : null;
  if (body.target && !target)
    throw new NoviError("not-found", "There is no such uploaded table, or you cannot change it.");
  if (target && target.uploadRevision !== body.target?.revision) throw changed();
  const folderId = await claimSyncFolder(services.db, services.config.syncDir);
  return transaction(services.db, async (tx) => {
    const settings = await holdUploads(tx);
    const active = await tx
      .select({ user: uploads.userId, stage: uploads.stage })
      .from(uploads)
      .where(and(live, inArray(uploads.stage, ["sending", "ready", "reading", "published"])));
    const own = active.filter((a) => a.user === user.userId);
    // Waiting frees a place only while a file is being read: a draft the person left stays until it is cleared.
    if (own.length >= 3)
      throw own.some((a) => a.stage === "sending" || a.stage === "ready") ? unfinished() : busy();
    if (active.length >= 12) throw busy();
    const source = await ensureSource(services, tx, user, settings.source);
    const [copy] = await tx
      .select({ bytes: syncedCopies.bytes })
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, source));
    await checkSpace(tx, services.config.uploads.totalBytes, body.size + (copy?.bytes ?? 0));
    const [row] = await tx
      .insert(uploads)
      .values({
        id: newId(),
        source,
        userId: user.userId,
        fileName: body.fileName,
        size: body.size,
        stage: "sending",
        mode: body.target?.mode ?? "create",
        name:
          target?.displayName ??
          (body.fileName
            .replace(/\.[^.]+$/, "")
            .trim()
            .slice(0, 255) ||
            "Table"),
        physical: target?.name ?? "",
        tableId: target?.id ?? newId(),
        revision: target?.uploadRevision ?? 0,
        plan: { version: 1, choices: {}, folder: folderId },
        // A lost reservation reply must not occupy a full draft slot for an hour.
        expiresAt: sql`${DB_NOW} + ${interval(120000)}`,
      })
      .returning();
    if (!row) throw busy();
    return row;
  });
}
/** A busy source or receiver can be retried with the same file. */
export const busy = () =>
  new NoviError(
    "rate-limited",
    "Other files are being uploaded. Wait for one to finish and try again.",
  );
/** The person's own drafts hold their places, and nothing anyone else finishes will free one. */
export const unfinished = () =>
  new NoviError(
    "rate-limited",
    "Finish or cancel an upload where it is open. An unused place clears after two minutes. A draft with data clears after an hour.",
  );
/** Conflicting table or audience change. */
export const changed = () =>
  new NoviError(
    "conflict",
    "This table or its permissions changed. Open it again to check before saving.",
  );

async function checkFolder(services: Services, row: Upload) {
  if (row.plan.folder !== (await syncFolderId(services.config.syncDir)))
    throw new NoviError(
      "unavailable",
      "This server cannot see the upload folder. Ask the operator to share the sync folder between servers.",
    );
}

/** Only one chunk is retained while its write is pending. Temporary files are
 * private to a request until an entire part has arrived and the row is locked. */
export async function part(
  services: Services,
  user: UserSubject,
  id: string,
  index: number,
  request: Pick<Request, "body" | "headers">,
  held?: (bytes: number) => void,
) {
  await requireUpload(services.db, user);
  const row = await own(services.db, user, id);
  const size = partSize(row.size, index);
  const wrong = () =>
    new NoviError(
      "invalid-request",
      `Send this part again with the expected size, at most ${requestSize(UPLOAD_PART_BYTES)}.`,
    );
  const { headers } = request;
  if (!size || headers.has("transfer-encoding") || Number(headers.get("content-length")) !== size)
    throw wrong();
  if (row.parts.includes(index)) return { received: received(row) };
  if (row.stage !== "sending") throw changed();
  await checkFolder(services, row);
  await mkdir(folder(services, id), { recursive: true, mode: 0o700 });
  const temp = temporary(services, id);
  try {
    const handle = await open(temp, "wx", 0o600);
    const digest = createHash("sha256");
    try {
      const length = await readBody(
        request,
        size,
        async (value) => {
          held?.(value.byteLength);
          digest.update(value);
          await handle.writeFile(value);
          held?.(0);
        },
        wrong,
      );
      if (length !== size) throw wrong();
      // On the disk before the row says it is here: a part cut short by a power cut looks whole.
      await handle.sync();
    } finally {
      await handle.close();
    }
    return await transaction(
      services.db,
      async (tx) => {
        const current = await own(tx, user, id, true);
        if (!current.parts.includes(index)) {
          if (current.stage !== "sending") throw changed();
          await rename(temp, join(folder(services, id), String(index)));
          current.parts.push(index);
          const hashes = { ...current.plan.hashes, [index]: digest.digest("hex") };
          await tx
            .update(uploads)
            .set({ parts: current.parts, plan: { ...current.plan, hashes }, expiresAt: expires })
            .where(eq(uploads.id, id));
        }
        return { received: received(current) };
      },
      { tries: 1 },
    );
  } finally {
    await rm(temp, { force: true });
  }
}

/** Assemble without holding a database connection. Only the first finisher installs its file. */
export async function finish(services: Services, user: UserSubject, id: string) {
  await requireUpload(services.db, user);
  const row = await own(services.db, user, id);
  if (row.stage !== "sending") return row;
  await checkFolder(services, row);
  if (received(row) !== row.size)
    throw new NoviError(
      "invalid-request",
      "Some parts are missing. Send the remaining parts before finishing.",
    );
  const temp = temporary(services, id);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      for (let i = 0; i < row.parts.length; i++) {
        for await (const chunk of createReadStream(join(folder(services, id), String(i))))
          await handle.writeFile(chunk);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    const result = await transaction(
      services.db,
      async (tx) => {
        const current = await own(tx, user, id, true);
        if (current.stage === "sending") {
          await rename(temp, filePath(services, id));
          await tx
            .update(uploads)
            .set({ stage: "ready", expiresAt: expires, plan: { version: 1, choices: {} } })
            .where(eq(uploads.id, id));
          current.stage = "ready";
        }
        return current;
      },
      { tries: 1 },
    );
    for (const i of row.parts) await rm(join(folder(services, id), String(i)), { force: true });
    return result;
  } catch (error) {
    // Another request may have finished and removed the parts during assembly.
    const current = await own(services.db, user, id);
    if (current.stage !== "sending") return current;
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

/** Abandon an unconfirmed file. A confirmation that reached the server first stands. */
export async function discard(services: Services, user: UserSubject, id: string) {
  await requireUpload(services.db, user);
  const removed = await services.db
    .delete(uploads)
    .where(
      and(
        eq(uploads.id, id),
        eq(uploads.userId, user.userId),
        inArray(uploads.stage, ["ready", "sending", "failed"]),
      ),
    )
    .returning({ id: uploads.id });
  // A preview that ends just now can still add its facts to the folder being removed.
  if (removed.length)
    await rm(folder(services, id), { recursive: true, force: true, maxRetries: 3 });
}

/** List before deciding. A folder or part is created only after its reservation. */
export async function tidyUploads(services: Services) {
  if (!(await ownsSyncFolder(services.db, services.config.syncDir))) return;
  const listed = await readdir(root(services)).catch(() => [] as string[]);
  await services.db
    .delete(uploads)
    .where(
      or(
        and(eq(uploads.stage, "retired"), lt(uploads.expiresAt, DB_NOW)),
        and(eq(uploads.mode, "remove"), eq(uploads.stage, "done"), lt(uploads.expiresAt, DB_NOW)),
        and(inArray(uploads.stage, ["sending", "ready", "failed"]), lt(uploads.expiresAt, DB_NOW)),
      ),
    );
  for (const id of listed) {
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const [row] = await services.db
      .select({ stage: uploads.stage })
      .from(uploads)
      .where(eq(uploads.id, id));
    if (!row || row.stage === "retired")
      await rm(folder(services, id), { recursive: true, force: true });
    else if (row.stage !== "sending") {
      for (const part of await readdir(folder(services, id)).catch(() => [] as string[])) {
        if (part !== "data" && !(part === "facts" && row.stage === "ready"))
          await rm(join(folder(services, id), part), { force: true });
      }
    }
  }
}
