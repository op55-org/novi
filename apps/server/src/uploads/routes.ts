import { isDeepStrictEqual } from "node:util";
import { allowedName, previewFile } from "@novi/connectors";
import {
  ADMIN_GROUP_ID,
  type FileChoices,
  type FileReading,
  NoviError,
  newId,
  type UploadReview,
  type UploadStatus,
  uploadRoutes,
} from "@novi/core";
import { and, eq, ne, sql } from "drizzle-orm";
import { accessFor } from "../access/checker.ts";
import {
  canUpload,
  managedTable,
  ownTables,
  requireUpload,
  uploadAudience,
  uploadImpact,
  uploadPermissions,
} from "../access/uploads.ts";
import { advanceMetadataGeneration, holdSource } from "../datasources/metadata.ts";
import { queueSync } from "../datasources/sync.ts";
import type { Executor } from "../db/database.ts";
import {
  dataSources,
  groups,
  tables,
  uploadGrants,
  uploadSettings,
  uploads,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import type { Router } from "../http/router.ts";
import type { UserSubject } from "../identity/subject.ts";
import { audit } from "../services/audit.ts";
import { readInstanceSettings } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import {
  begin,
  busy,
  changed,
  discard,
  ensureSource,
  expires,
  filePath,
  finish,
  holdUploads,
  own,
  part,
  received,
  type Upload,
} from "./files.ts";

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
  if (row.stage === "retired") throw noTable();
  const result: UploadStatus = {
    id: row.id,
    fileName: row.fileName,
    name: row.name,
    size: row.size,
    received: received(row),
    parts: row.parts,
    ...(row.stage === "sending" && row.plan.hashes ? { hashes: row.plan.hashes } : {}),
    stage: row.stage,
    error: row.error,
    target:
      row.mode === "append" || row.mode === "replace"
        ? { mode: row.mode, id: row.tableId, revision: row.revision }
        : null,
    choices: row.plan.choices,
    rows: 0,
    table: null,
  };
  if (row.stage !== "reading" && row.stage !== "done") return result;
  const [source] = await services.db
    .select({ status: dataSources.syncStatus })
    .from(dataSources)
    .where(eq(dataSources.id, row.source));
  if (row.stage === "reading" || source?.status !== "ok") {
    result.stage = "reading";
    result.rows = row.stage === "done" ? (row.plan.reading?.rows ?? 0) : (row.plan.rowsRead ?? 0);
    if (row.stage === "done" && (source?.status === "failed" || source?.status === "unfinished")) {
      result.stage = "failed";
      result.error =
        "The table could not be read. Ask an administrator to check the data source’s last sync.";
    }
  } else {
    result.rows = row.plan.reading?.rows ?? 0;
    const access = await accessFor(services, user).tableAccess(row.source, {
      tableId: row.tableId,
      schema: null,
    });
    if (row.mode !== "remove" && access.level === "query")
      result.table = { source: row.source, name: row.physical };
  }
  return result;
}
const kept = (reading: FileReading) => reading.columns.filter((c) => !c.omit);
function sameType(a: FileReading["columns"][number], b: FileReading["columns"][number]) {
  const type = (c: typeof a) =>
    c.type === "month-first" || c.type === "day-first" ? "date" : c.type;
  return type(a) === type(b) && a.scale === b.scale;
}

async function account(db: Executor, user: UserSubject, row: Upload, reading: FileReading) {
  const groups = await uploadAudience(db, row.source, row.tableId);
  const [source] = await db
    .select({ zone: dataSources.timeZone })
    .from(dataSources)
    .where(eq(dataSources.id, row.source));
  const timeZone = source?.zone ?? (await readInstanceSettings(db)).reportTimeZone;
  let problem: string | null = null;
  const changedColumns: string[] = [];
  if (row.mode !== "create") {
    const table = await managedTable(db, user, row.tableId);
    if (!table) throw noTable();
    if (row.revision !== table.uploadRevision) throw changed();
    const [first] = await db
      .select({ plan: uploads.plan })
      .from(uploads)
      .where(and(eq(uploads.tableId, row.tableId), eq(uploads.stage, "done")))
      .orderBy(uploads.generation)
      .limit(1);
    if (!first?.plan.reading) throw changed();
    const next = new Map(kept(reading).map((c) => [c.name, c]));
    for (const prior of kept(first.plan.reading)) {
      const match = next.get(prior.name);
      if (!match || !sameType(prior, match)) {
        changedColumns.push(prior.name);
        if (row.mode === "append")
          problem ??= match
            ? `Give “${prior.name}” the same type and decimal places as the table.`
            : `The file needs a column called “${prior.name}”.`;
      }
      next.delete(prior.name);
    }
    if (row.mode === "append" && next.size)
      problem ??= `Leave out “${next.keys().next().value}”. The table has no such column.`;
  }
  return {
    groups,
    problem,
    timeZone,
    impact: await uploadImpact(db, user, row.source, row.physical, changedColumns),
  };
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
      choices,
      maxColumns: services.config.uploads.columns,
      maxBytes: Math.min(1024 * 1024, services.pipeline.limits.maxResultBytes),
      maxRows: Math.min(12, services.pipeline.limits.maxRows),
    },
    signal,
    Math.min(300000, services.pipeline.limits.timeoutMs),
  );
  const { reading, problems } = sample;
  const accountOf = await account(services.db, user, row, reading);
  const bad = reading.columns.find((c, i) => !c.omit && !c.emptyInvalid && problems[i]?.count);
  const problem = !kept(reading).length
    ? "Keep at least one column."
    : bad
      ? `Choose another type for “${bad.name}” or leave unreadable values empty.`
      : accountOf.problem;
  const plan = { version: 1 as const, choices, token, reading, ...accountOf, problem };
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
    .where(and(eq(uploads.stage, "reading"), ne(uploads.id, row.id)))
    .limit(1);
  if (other || !(await queueSync(services, tx, row.source))) throw busy();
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
    if (row.stage === "reading" || row.stage === "done") {
      if (row.mode === "create" && input.name !== row.name) throw changed();
      return row;
    }
    if (row.stage !== "ready") throw changed();
    if (plan.problem) throw new NoviError("invalid-request", plan.problem);
    await holdSource(tx, row.source);
    const check = await account(tx, user, row, plan.reading);
    if (
      check.problem ||
      check.timeZone !== plan.timeZone ||
      !isDeepStrictEqual(check.groups, plan.groups) ||
      !isDeepStrictEqual(check.impact, plan.impact)
    )
      throw changed();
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
      .set({ stage: "reading", name: row.name, physical: row.physical })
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
    receive(subject.userId, () => part(services, subject, params.id, params.part, c.req.raw.body)),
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
  router.route(uploadRoutes.confirm, async ({ actor, params, body }) =>
    status(services, actor.subject, await confirm(services, actor, params.id, body)),
  );
  router.route(uploadRoutes.mine, ({ subject, query }) => ownTables(db, subject, query.after));
  router.route(uploadRoutes.manage, async ({ subject, params }) => {
    const table = await managedTable(db, subject, params.id);
    if (!table) return null;
    return {
      id: table.id,
      name: table.displayName,
      revision: table.uploadRevision,
      impact: await uploadImpact(db, subject, table.datasourceId, table.name, [], true),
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
      if (
        table.uploadRevision !== body.revision ||
        !isDeepStrictEqual(
          body.impact,
          await uploadImpact(tx, subject, table.datasourceId, table.name, [], true),
        )
      )
        throw changed();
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
          plan: { version: 1, choices: {}, impact: body.impact },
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
      const [group] = await tx
        .select({ id: groups.id })
        .from(groups)
        .where(eq(groups.id, body.groupId));
      if (!group || body.groupId === ADMIN_GROUP_ID)
        throw new NoviError("invalid-request", "Choose another group.");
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
