import { rm } from "node:fs/promises";
import { allowedName, previewFile } from "@novi/connectors";
import {
  type FileChoices,
  NoviError,
  newId,
  type UploadReview,
  type UploadStatus,
  uploadRoutes,
} from "@novi/core";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  canUpload,
  managedTable,
  ownTables,
  queryableUploads,
  requireUpload,
  requireUploadGroup,
  uploadImpact,
  uploadPermissions,
} from "../access/uploads.ts";
import { engineWarning } from "../datasources/engine-hosts.ts";
import { advanceMetadataGeneration, holdSource } from "../datasources/metadata.ts";
import { queueSync } from "../datasources/sync.ts";
import type { Executor } from "../db/database.ts";
import {
  dataSources,
  syncedCopies,
  tables,
  uploadGrants,
  uploadSettings,
  uploads,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Router } from "../http/router.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";
import {
  begin,
  busy,
  changed,
  discard,
  ensureSource,
  expires,
  factsPath,
  filePath,
  finish,
  holdUploads,
  own,
  part,
  received,
  type Upload,
} from "./files.ts";
import { failedImpact, receiptRevision } from "./receipt.ts";
import { account, checkImpact, checkReview, kept } from "./review.ts";

type UserActor = Actor & { subject: UserSubject };
const noTable = () =>
  new NoviError("not-found", "There is no such uploaded table, or you cannot change it.");
const nameTaken = () =>
  new NoviError("conflict", "An uploaded table already has this name. Choose another.", {
    details: { field: "name" },
  });
async function available(tx: Executor, source: string, id: string, name: string) {
  const [taken] = await tx
    .select({ id: tables.id })
    .from(tables)
    .where(
      and(
        eq(tables.datasourceId, source),
        ne(tables.id, id),
        eq(tables.active, true),
        sql`lower(${tables.displayName})=lower(${name})`,
      ),
    )
    .limit(1);
  if (taken) throw nameTaken();
}

async function status(services: Services, user: UserSubject, row: Upload): Promise<UploadStatus> {
  const result: UploadStatus = {
    id: row.id,
    fileName: row.fileName,
    name: row.name,
    size: row.size,
    received: received(row),
    parts: row.parts,
    ...(row.stage === "sending" && row.plan.hashes ? { hashes: row.plan.hashes } : {}),
    stage: row.stage === "published" ? "reading" : row.stage === "retired" ? "done" : row.stage,
    error: row.error,
    target:
      row.mode === "append" || row.mode === "replace"
        ? { mode: row.mode, id: row.tableId, revision: row.revision }
        : null,
    choices: row.plan.choices,
    rows: 0,
    table: null,
  };
  if (row.stage === "failed" && row.mode !== "create" && row.plan.impact) {
    const impact = await failedImpact(services, user, row);
    if (impact) result.impact = impact;
  }
  if (row.stage === "reading") result.rows = row.plan.rowsRead ?? 0;
  if (row.stage === "published" || result.stage === "done")
    result.rows = row.plan.reading?.rows ?? 0;
  if (result.stage === "done" && row.mode !== "remove") {
    const [table] = await services.db
      .select({ id: tables.id })
      .from(tables)
      .where(and(eq(tables.id, row.tableId), eq(tables.active, true)));
    if (
      table &&
      (
        await queryableUploads(services, services.db, user, [{ id: table.id, source: row.source }])
      ).has(table.id)
    )
      result.table = { source: row.source, name: row.physical };
  }
  return result;
}
async function review(
  services: Services,
  user: UserSubject,
  id: string,
  choices: FileChoices,
  signal: AbortSignal,
): Promise<UploadReview> {
  await requireUpload(services.db, user);
  const token = newId();
  const row = await transaction(services.db, async (tx) => {
    const row = await own(tx, user, id, true);
    if (row.stage !== "ready") throw changed();
    await tx
      .update(uploads)
      .set({ plan: { version: 1, choices, token } })
      .where(eq(uploads.id, id));
    return row;
  });
  const sample = await previewFile(
    {
      file: filePath(services, id),
      facts: factsPath(services, id),
      choices,
      maxColumns: services.config.uploads.columns,
      maxBytes: Math.min(1024 * 1024, services.pipeline.limits.maxResultBytes),
      maxRows: Math.min(12, services.pipeline.limits.maxRows),
    },
    signal,
    Math.min(300000, services.pipeline.limits.timeoutMs),
    {
      of: row.source,
      ended: engineWarning(services.logger, "reading an uploaded file", row.source),
    },
  );
  const { reading, problems } = sample;
  const { columnOrder, ...accountOf } = await account(
    services,
    services.db,
    user,
    row,
    reading,
    choices,
  );
  const bad = reading.columns.find((c, i) => !c.omit && !c.emptyInvalid && problems[i]?.count);
  const problem = !kept(reading).length
    ? "Keep at least one column."
    : bad
      ? `Choose another type for “${bad.name}” or leave unreadable values empty.`
      : accountOf.problem;
  const plan = { version: 1 as const, choices, token, reading, columnOrder, ...accountOf, problem };
  const [stored] = await services.db
    .update(uploads)
    .set({ plan })
    .where(
      and(eq(uploads.id, id), eq(uploads.stage, "ready"), sql`${uploads.plan}->>'token'=${token}`),
    )
    .returning({ id: uploads.id });
  if (!stored) throw changed();
  return { ...sample, ...accountOf, token, problem };
}

async function schedule(services: Services, tx: Executor, actor: UserActor, row: Upload) {
  const [other] = await tx
    .select({ id: uploads.id })
    .from(uploads)
    .where(and(inArray(uploads.stage, ["reading", "published"]), ne(uploads.id, row.id)))
    .limit(1);
  if (other || !(await queueSync(services, tx, row.source))) throw busy();
  // The passes that stopped their servers were of another change. This one is a person's, who
  // is owed its own attempts, and no sync is under way whose count this would forget.
  await tx
    .update(syncedCopies)
    .set({ unendedPasses: 0 })
    .where(eq(syncedCopies.datasourceId, row.source));
  await tx
    .update(dataSources)
    .set({ syncStatus: "pending", syncProgress: null })
    .where(eq(dataSources.id, row.source));
  await audit(services, tx, actor, {
    action: "table.update",
    entityType: "table",
    entityId: row.tableId,
    details: { operation: row.mode },
  });
}

async function confirm(
  services: Services,
  actor: UserActor,
  id: string,
  input: { name: string; token: string },
) {
  const user = actor.subject;
  await requireUpload(services.db, user);
  return transaction(services.db, async (tx) => {
    await holdUploads(tx);
    const row = await own(tx, user, id, true);
    const plan = row.plan;
    if (input.token !== plan.token || !plan.reading) throw changed();
    if (row.stage === "reading" || row.stage === "published" || row.stage === "done") {
      if (row.mode === "create" && input.name !== row.name) throw changed();
      return row;
    }
    if (row.stage !== "ready") throw changed();
    if (plan.problem) throw new NoviError("invalid-request", plan.problem);
    await holdSource(tx, row.source);
    if (row.mode !== "create") plan.receiptRevision = await receiptRevision(services, tx, user);
    await checkReview(services, tx, user, row);
    if (row.mode === "create") {
      await available(tx, row.source, row.tableId, input.name);
      row.name = input.name;
      row.physical = allowedName(input.name);
      // A retired name still has questions and grants. Never give a new table that identity.
      const [prior] = await tx
        .select({ id: tables.id })
        .from(tables)
        .where(
          and(
            eq(tables.datasourceId, row.source),
            sql`lower(${tables.name})=lower(${row.physical})`,
          ),
        )
        .limit(1);
      if (prior) row.physical = `file_${row.tableId}`;
    }
    await schedule(services, tx, actor, row);
    await tx
      .update(uploads)
      .set({ stage: "reading", name: row.name, physical: row.physical, plan })
      .where(eq(uploads.id, id));
    row.stage = "reading";
    return row;
  });
}

/** Bounded per-server work in addition to the reservations all servers share. */
function turns(limit: number, personal: number) {
  const active = new Map<string, number>();
  let count = 0;
  return async <T>(id: string, work: () => Promise<T>) => {
    if (count >= limit || (active.get(id) ?? 0) >= personal) throw busy();
    count++;
    active.set(id, (active.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      count--;
      const left = (active.get(id) ?? 1) - 1;
      if (left) active.set(id, left);
      else active.delete(id);
    }
  };
}

/** File transport, confirmation and changes to uploaded tables. */
export function registerUploads(router: Router, services: Services) {
  const db = services.db;
  const receive = turns(12, 3),
    read = turns(4, 2);
  router.route(uploadRoutes.options, async ({ subject }) => ({
    allowed: await canUpload(db, subject),
    ...services.config.uploads,
  }));
  router.route(uploadRoutes.begin, async ({ subject, body }) =>
    status(services, subject, await begin(services, subject, body)),
  );
  router.route(uploadRoutes.part, async ({ subject, params, c }) =>
    receive(subject.userId, () => part(services, subject, params.id, params.part, c.req.raw)),
  );
  router.route(uploadRoutes.finish, async ({ subject, params }) =>
    receive(subject.userId, async () =>
      status(services, subject, await finish(services, subject, params.id)),
    ),
  );
  router.route(uploadRoutes.discard, async ({ subject, params }) => {
    await discard(services, subject, params.id);
    return { ok: true as const };
  });
  router.route(uploadRoutes.status, async ({ subject, params }) => {
    await requireUpload(db, subject);
    return status(services, subject, await own(db, subject, params.id));
  });
  router.route(uploadRoutes.preview, async ({ subject, params, body, c }) =>
    read(subject.userId, () => review(services, subject, params.id, body, c.req.raw.signal)),
  );
  router.route(uploadRoutes.confirm, async ({ actor, params, body }) => {
    const row = await confirm(services, actor, params.id, body);
    // Only a draft is previewed again. What a preview still running adds goes with the minute job.
    await rm(factsPath(services, row.id), { force: true }).catch(() => {});
    return status(services, actor.subject, row);
  });
  router.route(uploadRoutes.mine, ({ subject, query }) =>
    ownTables(services, subject, query.after),
  );
  router.route(uploadRoutes.manage, async ({ subject, params }) => {
    const table = await managedTable(db, subject, params.id);
    if (!table) return null;
    return {
      id: table.id,
      name: table.displayName,
      revision: table.uploadRevision,
      impact: await uploadImpact(services, db, subject, table.datasourceId, table.name, [], null),
    };
  });
  router.route(uploadRoutes.rename, async ({ subject, params, body, actor }) =>
    transaction(db, async (tx) => {
      await holdUploads(tx);
      const table = await managedTable(tx, subject, params.id);
      if (!table) throw noTable();
      if (table.uploadRevision !== body.revision) throw changed();
      await holdSource(tx, table.datasourceId);
      await available(tx, table.datasourceId, table.id, body.name);
      await tx
        .update(tables)
        .set({
          displayName: body.name,
          uploadRevision: body.revision + 1,
          updatedAt: services.clock.now(),
        })
        .where(eq(tables.id, table.id));
      await advanceMetadataGeneration(services, tx, table.datasourceId);
      await audit(services, tx, actor, {
        action: "table.update",
        entityType: "table",
        entityId: table.id,
        details: { changed: ["displayName"] },
      });
      return { ok: true as const };
    }),
  );
  router.route(uploadRoutes.remove, async ({ subject, params, body, actor }) => {
    const row = await transaction(db, async (tx) => {
      await holdUploads(tx);
      const table = await managedTable(tx, subject, params.id);
      if (!table) throw noTable();
      if (table.uploadRevision !== body.revision) throw changed();
      await holdSource(tx, table.datasourceId);
      const revision = await receiptRevision(services, tx, subject);
      checkImpact(
        body.impact,
        await uploadImpact(services, tx, subject, table.datasourceId, table.name, [], null),
      );
      const [row] = await tx
        .insert(uploads)
        .values({
          id: newId(),
          source: table.datasourceId,
          userId: subject.userId,
          mode: "remove",
          fileName: "",
          size: 0,
          tableId: table.id,
          physical: table.name,
          name: table.displayName,
          revision: body.revision,
          stage: "reading",
          plan: { version: 1, choices: {}, impact: body.impact, receiptRevision: revision },
          expiresAt: expires,
        })
        .returning();
      if (!row) throw busy();
      await schedule(services, tx, actor, row);
      return row;
    });
    return status(services, subject, row);
  });
  router.route(uploadRoutes.permissions, async () => uploadPermissions(db));
  router.route(uploadRoutes.grant, async ({ actor, body, subject }) =>
    transaction(db, async (tx) => {
      const settings = await holdUploads(tx);
      if (body.revision !== settings.revision) throw changed();
      await requireUploadGroup(tx, body.groupId);
      const source = await ensureSource(services, tx, subject, settings.source);
      if (body.allowed)
        await tx.insert(uploadGrants).values({ groupId: body.groupId }).onConflictDoNothing();
      else await tx.delete(uploadGrants).where(eq(uploadGrants.groupId, body.groupId));
      await tx
        .update(uploadSettings)
        .set({ revision: settings.revision + 1 })
        .where(eq(uploadSettings.id, 1));
      await audit(services, tx, actor, {
        action: "permissions.replace-data",
        entityType: "datasource",
        entityId: source,
        details: { upload: body.allowed, groupId: body.groupId },
      });
      return uploadPermissions(tx);
    }),
  );
}
