import {
  ADMIN_GROUP_ID,
  type Expr,
  NoviError,
  type RelationInfo,
  resolveTableAccess,
  type UploadImpact,
} from "@novi/core";
import { compatible, resolveTableExpression } from "@novi/query";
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
import { isAdministrator, type UserSubject } from "../identity/subject.ts";
import { loadRelations } from "../pipeline/metadata.ts";
import { policyProblems } from "../pipeline/policies.ts";
import type { Services } from "../services.ts";
import { accessFor, toDataGrant } from "./checker.ts";
import { canSeeData, queryAccess } from "./query-access.ts";
import { uploadLinks } from "./upload-links.ts";
import { mentionsTable, uploadUses } from "./upload-uses.ts";

/**
 * An agent gets no upload authority, even when acting for an administrator,
 * and neither does a public link's visitor, who acts as the person who made it.
 */
export async function canUpload(
  db: Executor,
  subject: UserSubject,
  owner?: string,
): Promise<boolean> {
  if (subject.invocation !== null || subject.link) return false;
  if (isAdministrator(subject)) return true;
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
export async function ownTables(
  services: Services,
  subject: UserSubject,
  after: string | undefined,
) {
  const db = services.db;
  await requireUpload(db, subject);
  const rows = await db
    .select({ id: tables.id, name: tables.displayName, source: tables.datasourceId })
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
  const page = rows.slice(0, 50);
  const allowed = await queryableUploads(services, db, subject, page);
  return {
    tables: page.map(({ id, name }) => ({ id, name, canQuery: allowed.has(id) })),
    next: rows.length > 50 ? (rows[49]?.id ?? null) : null,
  };
}

/** Which uploaded tables the sender can run a question on. Apply their
 * effective row policies to the proposed relation or the live fields. */
export async function queryableUploads(
  services: Services,
  db: Executor,
  subject: UserSubject,
  items: readonly { id: string; source: string }[],
  proposed?: RelationInfo,
) {
  const allowed = new Set<string>();
  const checker = accessFor({ db }, subject);
  const limited = new Map<string, { tableId: string; policies: Expr[] }[]>();
  for (const { id, source } of items) {
    const access = await checker.tableAccess(source, { tableId: id, schema: null });
    if (access.level !== "query") continue;
    allowed.add(id);
    if (access.rows !== "all") {
      const list = limited.get(source) ?? [];
      list.push({ tableId: id, policies: access.rows });
      limited.set(source, list);
    }
  }
  for (const [source, tables] of limited) {
    const problems = await policyProblems(
      { db, engines: services.engines, pipeline: services.pipeline },
      source,
      tables,
      subject.attributes,
      proposed
        ? new Map(
            tables.map(({ tableId }) => [
              tableId,
              { relation: proposed, displayName: proposed.displayName },
            ]),
          )
        : undefined,
    );
    for (const id of problems.keys()) allowed.delete(id);
  }
  return allowed;
}

// A grant applies to a group. Resolve its column expressions without
// substituting one member's attributes for everybody else's.
function applies(services: Services, policy: Expr, relation: RelationInfo) {
  const check = resolveTableExpression(policy, relation, {
    functions: services.pipeline.functions,
  });
  return (
    check.expr.type === "boolean" &&
    !check.diagnostics.some((d) => d.severity === "error" && d.code !== "attribute-not-allowed")
  );
}

/** Group grants use the same most-specific-wins decision as a run. */
export async function uploadAudience(
  services: Services,
  db: Executor,
  source: string,
  tableId: string,
  proposed?: RelationInfo,
) {
  const grants = (
    await db.select().from(dataGrants).where(eq(dataGrants.datasourceId, source))
  ).map(toDataGrant);
  const relation =
    proposed ??
    (grants.some((g) => g.rowPolicy)
      ? (await loadRelations(db, source, [tableId])).get(tableId)?.relation
      : undefined);
  const ids = [...new Set(grants.map((g) => g.groupId))].filter((id) => {
    if (id === ADMIN_GROUP_ID) return false;
    const access = resolveTableAccess(grants, new Set([id]), source, { tableId, schema: null });
    return (
      access.level !== "none" &&
      (access.rows === "all" ||
        (relation && access.rows.every((policy) => applies(services, policy, relation))))
    );
  });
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
  services: Services,
  db: Executor,
  subject: UserSubject,
  source: string,
  table: string,
  columns: string[],
  proposed: RelationInfo | null | undefined,
  mode: "create" | "replace" | "append" | "remove" = "remove",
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
  if (mode === "create") return result;
  const checker = accessFor({ db }, subject);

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
  const finish = () => {
    result.signature = services.secrets.digest("upload-impact", JSON.stringify([owned.id, uses]));
    return result;
  };
  const comparison =
    proposed === undefined ? undefined : await uploadUses(services, db, source, table, proposed);
  const current = comparison?.current;
  // Only the physical table can tell a removal from a pure addition.
  // A publication using SQL alone need not declare any of its fields.
  const additionsOnly =
    proposed && current && columns.every((name) => !current.columns.some((c) => c.name === name));
  const links = await uploadLinks(
    services,
    db,
    subject,
    owned,
    additionsOnly ? undefined : proposed,
  );
  if (links) {
    result.links = links.summary;
    uses.push(...links.identities);
  }
  if (mode === "append") return finish();
  // Include every SQL revision on the source, even for same-schema
  // replacements. A tag or a computed identifier can pick a table at run time.
  const includeSql = async (q: typeof questions.$inferSelect) => {
    if (q.query.type !== "native" || q.datasourceId !== source) return;
    uses.push(["sql", q.id, q.revision]);
    if (mentionsTable(q.query, table)) return;
    result.possibleSql ??= { names: [], others: 0 };
    const possible = result.possibleSql;
    if (
      (await checker.questionContentLevel(q)) !== "none" &&
      canSeeData(await queryAccess({ db }, checker, q.query))
    )
      possible.names.push(q.name);
    else possible.others++;
  };
  if (proposed === undefined) {
    const statements = await db
      .select()
      .from(questions)
      .where(
        and(
          isNull(questions.archivedAt),
          eq(questions.datasourceId, source),
          eq(questions.queryType, "native"),
        ),
      )
      .orderBy(questions.id);
    for (const q of statements) await includeSql(q);
    return finish();
  }
  if (!comparison || !current)
    throw new NoviError("conflict", "This table is unavailable. Open it again.");
  const remaining = new Set(proposed?.columns.map((c) => c.name));
  const changed = new Set(current.columns.filter((c) => !remaining.has(c.name)).map((c) => c.name));
  // A column that stays under its name and holds another kind of value: a key to or from it joins nothing.
  const retyped = new Set(
    current.columns
      .filter((c) => {
        const next = proposed?.columns.find((n) => n.name === c.name);
        return next && !compatible(c.baseType, next.baseType);
      })
      .map((c) => c.name),
  );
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

  for (const { field: f, table: name } of saved) {
    const key = f.foreignKey;
    if (
      (f.tableId === owned.id && changed.has(f.name) && (f.edited.length || key || f.display)) ||
      (f.tableId === owned.id && retyped.has(f.name) && key) ||
      (key?.table === table && (changed.has(key.column) || retyped.has(key.column)))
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
    if (
      policy &&
      applies(services, policy, current) &&
      (!proposed || !applies(services, policy, proposed))
    )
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
      await includeSql(q);
      const showing = byQuestion.get(q.id) ?? [];
      // Even a still-valid listing can now return a column that collides
      // with one added two questions further down the graph.
      seen.add(q.id);
      ids.push(q.id);
      const affected = await comparison.breaks(q.query);
      if (!affected && !showing.some((c) => c.card.wiring.length)) continue;
      const visible =
        (await checker.questionContentLevel(q)) !== "none" &&
        canSeeData(await queryAccess({ db }, checker, q.query));
      if (affected && q.collectionId)
        add(result.names, q.name, visible, ["question", q.id, q.revision]);
      for (const { card, name, collection, parameters, revision } of showing) {
        const allowed = visible && (await checker.collectionLevel(collection)) !== "none";
        const title = `${name} · ${card.overrides.title ?? q.name}`;
        const identity = [card.id, revision, q.id, q.revision];
        if (affected) add(result.names, title, allowed, ["card", ...identity]);
        for (const { parameterId, target } of card.wiring) {
          const parameter = parameters.find((p) => p.id === parameterId);
          if (!parameter || !(await comparison.breaks(q.query, { type: parameter.type, target })))
            continue;
          add(result.filters, `${title} · ${parameter.name}`, allowed, [
            "wire",
            ...identity,
            parameterId,
            target,
          ]);
        }
      }
    }
    if (!ids.length) break;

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
  return finish();
}
