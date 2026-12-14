import { ADMIN_GROUP_ID, NoviError, resolveTableAccess, type UploadImpact } from "@novi/core";
import {
  followsForeignKeys,
  targetUsesTableColumns,
  usesColumns,
  usesTableColumns,
} from "@novi/query";
import { and, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  dashboardCards,
  dashboards,
  dataGrants,
  fields,
  groups,
  questions,
  tables,
  uploadGrants,
  uploadSettings,
} from "../db/schema.ts";
import { systemSubject, type UserSubject } from "../identity/subject.ts";
import type { SecretBox } from "../platform/secret-box.ts";
import { accessFor, toDataGrant } from "./checker.ts";
import { canSeeData, dependencyOrigins, queryAccess } from "./query-access.ts";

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

const eligible = ne(groups.id, ADMIN_GROUP_ID);

/** The data permissions page changes one group at the revision it saw. */
export async function uploadPermissions(db: Executor) {
  const [row] = await db.select().from(uploadSettings);
  return {
    revision: row?.revision ?? 0,
    source: row?.source ?? null,
    groups: await db
      .select({ id: groups.id, name: groups.name })
      .from(groups)
      .where(eligible)
      .orderBy(groups.name),
    allowed: (await db.select().from(uploadGrants)).map((g) => g.groupId),
  };
}

/** The groups that may receive a grant are exactly the ones offered for editing. */
export async function requireUploadGroup(db: Executor, id: string) {
  const [group] = await db
    .select({ id: groups.id })
    .from(groups)
    .where(and(eq(groups.id, id), eligible));
  if (!group) throw new NoviError("invalid-request", "Choose another group.");
}

/** Name only uses the person can see. The keyed digest distinguishes
 * different hidden uses even if the names and counts shown are identical. */
export async function uploadImpact(
  db: Executor,
  secrets: SecretBox,
  subject: UserSubject,
  source: string,
  table: string,
  columns: string[],
  remove = false,
): Promise<UploadImpact> {
  const result: UploadImpact = {
    names: [],
    filters: [],
    policies: [],
    metadata: [],
    others: 0,
    columns,
    signature: "",
  };
  if (!remove && !columns.length) return result;
  const checker = accessFor({ db }, subject);
  const system = accessFor({ db }, systemSubject("uploaded table dependencies"));
  const uses: unknown[] = [];
  const add = (list: string[], label: string, visible: boolean, identity: unknown[]) => {
    uses.push(identity);
    if (visible) list.push(label);
    else result.others++;
  };
  const [owned] = await db
    .select()
    .from(tables)
    .where(and(eq(tables.datasourceId, source), eq(tables.name, table)));
  if (!owned) throw new NoviError("conflict", "This table is unavailable. Open it again.");
  const changed = new Set(columns);
  const saved = await db
    .select({ field: fields, table: tables.displayName })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(
      and(
        eq(tables.datasourceId, source),
        eq(tables.active, true),
        eq(fields.active, true),
        or(eq(fields.tableId, owned.id), sql`${fields.foreignKey}->>'table'=${table}`),
      ),
    )
    .orderBy(fields.id);
  if (remove)
    for (const { field } of saved) if (field.tableId === owned.id) changed.add(field.name);
  for (const { field: f, table: name } of saved) {
    const key = f.foreignKey;
    if (
      (f.tableId === owned.id && changed.has(f.name) && (f.edited.length || key || f.display)) ||
      (key?.table === table && (remove || changed.has(key.column)))
    ) {
      add(result.metadata, `${name} · ${f.displayName}`, checker.isAdmin, [
        "field",
        f.id,
        f.edited,
        f.name,
        f.displayName,
        f.description,
        f.semanticType,
        f.temporalStorage,
        f.foreignKey,
        f.display,
        f.visibility,
      ]);
    }
  }
  if ([...owned.sortKey, ...owned.partitionKey].some((name) => changed.has(name)))
    add(result.metadata, owned.displayName, checker.isAdmin, [
      "keys",
      owned.id,
      owned.sortKey,
      owned.partitionKey,
    ]);
  const policies = await db
    .select({ name: groups.name, id: groups.id, policy: dataGrants.rowPolicy })
    .from(dataGrants)
    .innerJoin(groups, eq(groups.id, dataGrants.groupId))
    .where(eq(dataGrants.tableId, owned.id))
    .orderBy(groups.id);
  for (const { id, name, policy } of policies)
    if (policy && (remove || usesColumns(policy, changed)))
      add(result.policies, name, checker.isAdmin, ["policy", id, policy]);

  // Candidate cards include those reaching the table through a filter alone.
  let level = await db
    .select()
    .from(questions)
    .where(
      and(
        isNull(questions.archivedAt),
        sql`(
    (${questions.datasourceId}=${source} and (${questions.queryType}='native'
      or ${questions.readsBasis} is not null or exists (select 1 from ${dashboardCards} c
      where c.question_id=${questions.id} and c.wiring <> '[]'::jsonb)))
    or exists (select 1 from jsonb_array_elements(${questions.readTables}) r
      where r->>'table'=${table} and coalesce(r->>'datasourceId',${questions.datasourceId}::text)=${source})
  )`,
      ),
    )
    .orderBy(questions.id);
  const seen = new Set<string>();
  const wired = new Set<string>();
  let dependent = false;
  while (level.length) {
    const cards = await db
      .select({
        card: dashboardCards,
        collection: dashboards.collectionId,
        name: dashboards.name,
        parameters: dashboards.parameters,
        revision: dashboards.revision,
      })
      .from(dashboardCards)
      .innerJoin(dashboards, eq(dashboards.id, dashboardCards.dashboardId))
      .where(
        and(
          inIds(
            dashboardCards.questionId,
            level.map((q) => q.id),
          ),
          isNull(dashboards.archivedAt),
        ),
      )
      .orderBy(dashboardCards.id);
    const byQuestion = new Map<string, typeof cards>();
    for (const item of cards) {
      const id = item.card.questionId;
      if (!id) continue;
      const list = byQuestion.get(id);
      if (list) list.push(item);
      else byQuestion.set(id, [item]);
    }
    const ids: string[] = [];
    for (const q of level) {
      const showing = byQuestion.get(q.id) ?? [];
      const targets = showing.flatMap((c) => c.card.wiring.map((w) => w.target));
      const metadata = await dependencyOrigins(db, system, q.query, targets);
      const readsTable = q.readTables?.some(
        (r) => (r.datasourceId ?? q.datasourceId) === source && r.table === table,
      );
      const affected =
        dependent ||
        (remove && readsTable) ||
        ((readsTable || q.query.type === "native" || followsForeignKeys(q.query)) &&
          usesTableColumns(q.query, source, table, changed, metadata));
      if (!affected && !targets.length) continue;
      const visible =
        (await checker.questionContentLevel(q)) !== "none" &&
        canSeeData(await queryAccess({ db }, checker, q.query));
      if (affected) {
        seen.add(q.id);
        ids.push(q.id);
        if (q.collectionId) add(result.names, q.name, visible, ["question", q.id, q.revision]);
      }
      for (const { card, name, collection, parameters, revision } of showing) {
        const allowed = visible && (await checker.collectionLevel(collection)) !== "none";
        const title = `${name} · ${card.overrides.title ?? q.name}`;
        const identity = [card.id, revision, q.id, q.revision];
        if (affected) add(result.names, title, allowed, ["card", ...identity]);
        if (wired.has(card.id)) continue;
        wired.add(card.id);
        for (const { parameterId, target } of card.wiring) {
          if (!targetUsesTableColumns(q.query, target, source, table, changed, metadata)) continue;
          const parameter = parameters.find((p) => p.id === parameterId);
          add(result.filters, `${title} · ${parameter?.name ?? parameterId}`, allowed, [
            "wire",
            ...identity,
            parameterId,
            target,
          ]);
        }
      }
    }
    if (!ids.length) break;
    dependent = true;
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
  result.signature = secrets.digest("upload-impact", JSON.stringify([owned.id, uses]));
  return result;
}
