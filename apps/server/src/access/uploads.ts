import { ADMIN_GROUP_ID, NoviError, resolveTableAccess, type UploadImpact } from "@novi/core";
import { usesTableColumns } from "@novi/query";
import { and, eq, isNull, lt, ne, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  dashboardCards,
  dashboards,
  dataGrants,
  groups,
  questions,
  tables,
  uploadGrants,
  uploadSettings,
} from "../db/schema.ts";
import type { UserSubject } from "../identity/subject.ts";
import { accessFor, toDataGrant } from "./checker.ts";
import { canSeeData, queryAccess } from "./query-access.ts";

/** An agent gets no upload authority, even when acting for an administrator. */
export async function canUpload(
  db: Executor,
  subject: UserSubject,
  owner?: string,
): Promise<boolean> {
  if (subject.invocation !== null) return false;
  if (subject.isAdmin) return true;
  if (owner !== undefined && owner !== subject.userId) return false;
  const [grant] = await db
    .select()
    .from(uploadGrants)
    .where(inIds(uploadGrants.groupId, [...subject.groupIds]))
    .limit(1);
  return grant !== undefined;
}

/** Refuse before looking up a file. A draft always belongs to its sender alone. */
export async function requireUpload(db: Executor, subject: UserSubject) {
  if (!(await canUpload(db, subject)))
    throw new NoviError("forbidden", "Ask an administrator to allow your group to upload files.");
}

/** Management is independent of grants to query rows. Never return a stranger's table. */
export async function managedTable(db: Executor, subject: UserSubject, id: string) {
  if (!(await canUpload(db, subject))) return null;
  const [row] = await db
    .select()
    .from(tables)
    .where(and(eq(tables.id, id), eq(tables.active, true)));
  if (!row?.uploadedBy || !(await canUpload(db, subject, row.uploadedBy))) return null;
  return row;
}

/** A grant to manage a file can outlast a grant to read its rows. */
export async function ownTables(db: Executor, subject: UserSubject, after: string | undefined) {
  await requireUpload(db, subject);
  const rows = await db
    .select({ id: tables.id, name: tables.displayName })
    .from(tables)
    .where(
      and(
        eq(tables.uploadedBy, subject.userId),
        eq(tables.active, true),
        after ? lt(tables.id, after) : undefined,
      ),
    )
    .orderBy(sql`${tables.id} desc`)
    .limit(51);
  return { tables: rows.slice(0, 50), next: rows.length > 50 ? (rows[49]?.id ?? null) : null };
}

/** Group grants use the same most-specific-wins decision as a run. */
export async function uploadAudience(db: Executor, source: string, tableId: string) {
  const grants = (
    await db.select().from(dataGrants).where(eq(dataGrants.datasourceId, source))
  ).map(toDataGrant);
  const ids = [...new Set(grants.map((g) => g.groupId))].filter(
    (id) =>
      id !== ADMIN_GROUP_ID &&
      resolveTableAccess(grants, new Set([id]), source, { tableId, schema: null }).level !== "none",
  );
  return (
    await db
      .select({ name: groups.name })
      .from(groups)
      .where(inIds(groups.id, ids))
      .orderBy(groups.name)
  ).map((g) => g.name);
}

/** The data permissions page changes one group at the revision it saw. */
export async function uploadPermissions(db: Executor) {
  const [row] = await db.select().from(uploadSettings);
  return {
    revision: row?.revision ?? 0,
    groups: await db
      .select({ id: groups.id, name: groups.name })
      .from(groups)
      .where(ne(groups.id, ADMIN_GROUP_ID))
      .orderBy(groups.name),
    allowed: (await db.select().from(uploadGrants)).map((g) => g.groupId),
  };
}

/** Name only uses the person can see. Follow saved inputs to the dashboards above them. */
export async function uploadImpact(
  db: Executor,
  subject: UserSubject,
  source: string,
  table: string,
  columns: string[],
  remove = false,
): Promise<UploadImpact> {
  const result: UploadImpact = { names: [], others: 0, columns };
  if (!remove && !columns.length) return result;
  const checker = accessFor({ db }, subject);
  const direct = await db
    .select()
    .from(questions)
    .where(
      and(
        isNull(questions.archivedAt),
        sql`(
    (${questions.datasourceId}=${source} and ${questions.queryType}='native')
    or exists (select 1 from jsonb_array_elements(${questions.readTables}) r
      where r->>'table'=${table} and coalesce(r->>'datasourceId',${questions.datasourceId}::text)=${source})
  )`,
      ),
    )
    .orderBy(questions.id);
  const changed = new Set(columns);
  let level = direct.filter((q) => remove || usesTableColumns(q.query, source, table, changed));
  const seen = new Set<string>();
  while (level.length) {
    const ids = level.map((q) => q.id);
    const cards = await db
      .select({
        question: dashboardCards.questionId,
        collection: dashboards.collectionId,
        name: dashboards.name,
      })
      .from(dashboardCards)
      .innerJoin(dashboards, eq(dashboards.id, dashboardCards.dashboardId))
      .where(and(inIds(dashboardCards.questionId, ids), isNull(dashboards.archivedAt)))
      .orderBy(dashboardCards.id);
    for (const q of level) {
      seen.add(q.id);
      const visible =
        (await checker.questionContentLevel(q)) !== "none" &&
        canSeeData(await queryAccess({ db }, checker, q.query));
      if (q.collectionId) {
        if (visible) result.names.push(q.name);
        else result.others++;
      }
      for (const card of cards.filter((c) => c.question === q.id)) {
        if (visible && (await checker.collectionLevel(card.collection)) !== "none")
          result.names.push(`${card.name} · ${q.name}`);
        else result.others++;
      }
    }
    level = (
      await db
        .select()
        .from(questions)
        .where(
          and(isNull(questions.archivedAt), sql`${questions.builtOn} && ${sql.param(ids)}::uuid[]`),
        )
        .orderBy(questions.id)
    ).filter((q) => !seen.has(q.id));
  }
  return result;
}
