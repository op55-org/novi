import type { SyncedContext } from "@novi/connectors";
import { NoviError } from "@novi/core";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { canUpload } from "../access/uploads.ts";
import type { Executor } from "../db/database.ts";
import { dataSources, fields, tables, uploads } from "../db/schema.ts";
import { COLLECTION_TREE_LOCK } from "../db/transactions.ts";
import { loadUserSubject } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import { changed, checkSpace, expires, filePath, holdUploads, type Upload } from "./files.ts";
import { ImpactChanged } from "./receipt.ts";
import { checkReview } from "./review.ts";

/** The ordered input of a round. Only a publish holding the claim may commit the pending change. */
export async function copyInputs(services: Services, source: string) {
  const rows = await services.db
    .select()
    .from(uploads)
    .where(
      and(eq(uploads.source, source), inArray(uploads.stage, ["done", "published", "reading"])),
    )
    .orderBy(uploads.generation);
  const pending = rows.find((row) => row.stage === "reading");
  const files: NonNullable<SyncedContext["files"]> = [];
  const paths: Record<string, string> = {};
  for (const row of rows) {
    if (row.mode === "remove") continue;
    if (
      pending &&
      pending.tableId === row.tableId &&
      pending.mode !== "append" &&
      pending.id !== row.id
    )
      continue;
    let group = files.find((f) => f.name === row.physical);
    if (!group) {
      group = { name: row.physical, inputs: [], columnOrder: row.plan.columnOrder };
      files.push(group);
    }
    if (!row.plan.reading)
      throw new NoviError("unsupported", "The file's reading is missing. Restore the backup.");
    group.inputs.push({ id: row.id, reading: row.plan.reading });
    paths[row.id] = filePath(services, row.id);
  }
  const ordered = files.flatMap((file) => file.inputs);
  const before = ordered
    .slice(
      0,
      ordered.findIndex((input) => input.id === pending?.id),
    )
    .reduce((sum, input) => sum + input.reading.rows, 0);
  return { pending, files, paths, before };
}

/** The sender sees only rows of the file being added, even when the pass
 * begins with someone else's files or resumes in the middle of a table. */
export async function reportFileRows(
  tx: Executor,
  inputs: Awaited<ReturnType<typeof copyInputs>>,
  total: number,
) {
  const row = inputs.pending;
  if (!row?.plan.reading) return;
  const rowsRead = Math.min(row.plan.reading.rows, Math.max(0, total - inputs.before));
  await tx
    .update(uploads)
    .set({ plan: { ...row.plan, rowsRead } })
    .where(and(eq(uploads.id, row.id), eq(uploads.stage, "reading")));
}

/** Recheck the sender's authority, audience and revision at the instant the new copy takes effect. */
export async function publishFiles(
  services: Services,
  tx: Executor,
  pending: Upload | undefined,
  generation: number,
  bytes: number,
) {
  // Content writers take the shared side. Keep the checked set of
  // questions and wires fixed through commit, including new references.
  if (pending?.mode === "remove" || pending?.mode === "replace")
    await tx.execute(sql`select pg_advisory_xact_lock(${COLLECTION_TREE_LOCK})`);
  await holdUploads(tx);
  if (pending) {
    const row = pending;
    await tx
      .select({ id: dataSources.id })
      .from(dataSources)
      .where(eq(dataSources.id, row.source))
      .for("update");
    const [table] = await tx.select().from(tables).where(eq(tables.id, row.tableId));
    const user = await loadUserSubject(tx, row.userId, null);
    if (
      !user ||
      !(await canUpload(tx, user, table?.uploadedBy ?? row.userId)) ||
      (row.mode !== "create" && !table?.active) ||
      (table?.uploadRevision ?? 0) !== row.revision
    )
      throw changed();
    await checkReview(services, tx, user, row);
    if (row.mode === "create") {
      const [taken] = await tx
        .select({ id: tables.id })
        .from(tables)
        .where(
          and(
            eq(tables.datasourceId, row.source),
            eq(tables.active, true),
            sql`lower(${tables.displayName})=lower(${row.name})`,
          ),
        )
        .limit(1);
      if (taken) throw changed();
    }
    const now = services.clock.now();
    if (row.mode === "create") {
      // The regular metadata pass activates it and reads its columns, keeping this identity.
      await tx.insert(tables).values({
        id: row.tableId,
        datasourceId: row.source,
        name: row.physical,
        displayName: row.name,
        uploadedBy: row.userId,
        uploadRevision: 1,
        kind: "table",
        active: false,
        edited: [],
        createdAt: now,
        updatedAt: now,
      });
    } else {
      await tx
        .update(tables)
        .set({
          uploadRevision: row.revision + 1,
          updatedAt: now,
          ...(row.mode === "remove" ? { active: false } : {}),
        })
        .where(eq(tables.id, row.tableId));
      // Even a field whose type stayed the same may now have different values.
      await tx.update(fields).set({ fingerprint: null }).where(eq(fields.tableId, row.tableId));
    }
    if (row.mode === "replace" || row.mode === "remove") {
      await tx
        .update(uploads)
        .set({ stage: "retired", expiresAt: expires })
        .where(
          and(eq(uploads.tableId, row.tableId), eq(uploads.stage, "done"), ne(uploads.id, row.id)),
        );
    }
    const [applied] = await tx
      .update(uploads)
      .set({ stage: "published", generation })
      .where(and(eq(uploads.id, row.id), eq(uploads.stage, "reading")))
      .returning({ id: uploads.id });
    if (!applied) throw changed();
  }
  await checkSpace(tx, services.config.uploads.totalBytes, bytes);
}

/** Close the receipt in the metadata transaction holding the copy's claim.
 * A successor may finish the listing after a crash. Published inputs must
 * remain available to rebuild the copy even if listing failed. */
export async function finishPublishedFiles(tx: Executor, source: string, failed = false) {
  await tx
    .update(uploads)
    .set({
      stage: "done",
      error: failed
        ? "The rows were saved, but the table could not be opened. Ask an administrator to sync the data source."
        : null,
    })
    .where(and(eq(uploads.source, source), eq(uploads.stage, "published")));
}

/** What the sender of a file reads where the server stopped at each attempt to bring it in. */
export const UPLOAD_UNFINISHED =
  "This upload could not finish. Ask an administrator to check the data source.";

/** End an unrecoverable request with its copy's claim. Never let a later sync apply it. */
export async function failFiles(tx: Executor, source: string, message: string, error?: unknown) {
  const receipt = error instanceof ImpactChanged ? error.receipt : undefined;
  await finishPublishedFiles(tx, source, true);
  await tx
    .update(uploads)
    .set({
      stage: "failed",
      error: message,
      expiresAt: expires,
      ...(receipt ? { plan: receipt.plan } : {}),
    })
    .where(
      and(
        eq(uploads.source, source),
        eq(uploads.stage, "reading"),
        receipt ? eq(uploads.id, receipt.id) : undefined,
      ),
    );
}
