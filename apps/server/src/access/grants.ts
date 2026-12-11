import {
  ADMIN_GROUP_ID,
  type ContentGrant,
  type ContentPermissions,
  type DataGrant,
  type DataPermissions,
  type EffectiveAccess,
  EVERYONE_GROUP_ID,
  type Expr,
  explainTableAccess,
  type GroupSummary,
  groupsLiftingPolicy,
  NoviError,
  newId,
  ROOT_COLLECTION_ID,
  resolveSourceAccess,
  type SourceSchema,
  type UserAttributes,
  walkExpr,
} from "@novi/core";
import { and, asc, count, countDistinct, eq, gt, ilike, isNotNull, sql } from "drizzle-orm";
import { tableSummaries } from "../datasources/metadata.ts";
import { inIds, inTexts } from "../db/arrays.ts";
import { type Database, type Executor, rowsOf } from "../db/database.ts";
import { cursorSeal, decodeCursor, encodeCursor, type KeyPart, likeLiteral } from "../db/pages.ts";
import {
  contentGrants,
  dataGrants,
  dataSources,
  fields,
  groups,
  memberships,
  tables,
  users,
} from "../db/schema.ts";
import { transaction, treeChange } from "../db/transactions.ts";
import { audit } from "../services/audit.ts";
import { bumpCounter, CONTENT_GRANTS_REVISION, readCounter } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { type AccessChecker, loadCollectionNodes, pathOf, toDataGrant } from "./checker.ts";

/**
 * Reading and replacing grants, for the permissions screens, and explaining
 * one person's effective access. Administrators only: routes check that
 * through their contracts.
 */

async function groupSummaries(executor: Executor, ids?: Iterable<string>): Promise<GroupSummary[]> {
  const wanted = ids === undefined ? undefined : [...new Set(ids)];
  if (wanted?.length === 0) return [];
  const rows = await executor
    .select({ id: groups.id, name: groups.name })
    .from(groups)
    .where(wanted === undefined ? undefined : inIds(groups.id, wanted))
    .orderBy(asc(groups.name));
  const order = (id: string) => (id === EVERYONE_GROUP_ID ? 0 : id === ADMIN_GROUP_ID ? 1 : 2);
  return rows.sort((a, b) => order(a.id) - order(b.id));
}

async function requireGroups(executor: Executor, ids: Iterable<string>): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.includes(ADMIN_GROUP_ID)) {
    throw new NoviError(
      "invalid-request",
      "Administrators can do everything already; grants to them have no effect.",
    );
  }
  const found = await groupSummaries(executor, wanted);
  if (found.length !== wanted.length) {
    throw new NoviError("invalid-request", "A grant names a group that does not exist.");
  }
}

// ---------------------------------------------------------------------------
// Content grants
// ---------------------------------------------------------------------------

/**
 * The content grants a new installation starts with, set in the
 * transaction that makes its first administrator: Everyone may edit the
 * root collection, so the first people invited can save where their
 * colleagues will see it. It is a grant like any other, which an
 * administrator can narrow. Only setup calls this, so an installation set
 * up before keeps the grants it has.
 */
export async function grantStartingContent(tx: Executor, at: Date): Promise<void> {
  await tx
    .insert(contentGrants)
    .values({ groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "edit" })
    .onConflictDoUpdate({
      target: [contentGrants.groupId, contentGrants.collectionId],
      set: { level: "edit" },
    });
  // A screen that read the grants before setup meets a conflict instead of undoing this.
  const revision = await readCounter(tx, CONTENT_GRANTS_REVISION);
  await bumpCounter(tx, CONTENT_GRANTS_REVISION, revision, at);
}

/**
 * Reads in one snapshot: a transaction at repeatable read, so the grants
 * and the revision returned with them are of the same moment, and a replace
 * sent with that revision cannot silently undo grants the reader never saw.
 */
function snapshot<T>(db: Database, read: (executor: Executor) => Promise<T>): Promise<T> {
  return db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** Every content grant with the revision they are at, as of one moment. */
export function readContentPermissions(db: Database): Promise<ContentPermissions> {
  return snapshot(db, contentPermissionsIn);
}

async function contentPermissionsIn(executor: Executor): Promise<ContentPermissions> {
  const grants = await executor.select().from(contentGrants);
  const ids = [...new Set([ROOT_COLLECTION_ID, ...grants.map((grant) => grant.collectionId)])];
  const nodes = await loadCollectionNodes(executor, ids);
  const collections = ids.flatMap((id) => {
    const [node, ...above] = pathOf(nodes, id);
    if (!node) return [];
    const path = above.reverse().map((step) => ({ id: step.id, name: step.name }));
    return [{ id, name: node.name, path }];
  });
  return {
    revision: await readCounter(executor, CONTENT_GRANTS_REVISION),
    groups: await groupSummaries(executor),
    grants,
    collections,
  };
}

/**
 * Replaces every content grant. Personal collections take none (they are
 * their owner's), and a grant names each group and collection once:
 * decided inside the change's transaction, under the collection tree's
 * lock, as changes to where collections are decide theirs.
 */
export async function replaceContentGrants(
  services: Services,
  actor: Actor,
  input: { revision: number; grants: ContentGrant[] },
): Promise<ContentPermissions> {
  const seen = new Set<string>();
  for (const grant of input.grants) {
    const key = `${grant.groupId}/${grant.collectionId}`;
    if (seen.has(key)) {
      throw new NoviError("invalid-request", "A group has two grants on the same collection.");
    }
    seen.add(key);
  }
  // Under the collection tree's lock, so a collection moving into a personal one meanwhile is
  // either seen there and its grant refused, or meets the grant and is refused itself.
  return treeChange(services.db, "shared", async (tx) => {
    await requireGroups(
      tx,
      input.grants.map((grant) => grant.groupId),
    );
    const collectionIds = [...new Set(input.grants.map((grant) => grant.collectionId))];
    const nodes = await loadCollectionNodes(tx, collectionIds);
    for (const id of collectionIds) {
      const path = pathOf(nodes, id);
      if (path.length === 0) {
        throw new NoviError("invalid-request", "A grant names a collection that does not exist.");
      }
      if (path.at(-1)?.ownerId !== null) {
        throw new NoviError(
          "invalid-request",
          "Personal collections belong to their owner; they take no grants.",
        );
      }
    }
    if (!(await bumpCounter(tx, CONTENT_GRANTS_REVISION, input.revision, services.clock.now()))) {
      throw new NoviError(
        "conflict",
        "Someone changed these permissions while you were editing. Reload them and make your changes again.",
      );
    }
    await tx.delete(contentGrants);
    if (input.grants.length > 0) await tx.insert(contentGrants).values(input.grants);
    await audit(services, tx, actor, {
      action: "permissions.replace-content",
      entityType: "permissions",
      entityId: null,
      details: { grants: input.grants.length },
    });
    return contentPermissionsIn(tx);
  });
}

// ---------------------------------------------------------------------------
// Data grants
// ---------------------------------------------------------------------------

async function sourceTables(executor: Executor, datasourceId: string) {
  return executor
    .select({
      id: tables.id,
      schema: tables.schema,
      name: tables.name,
      displayName: tables.displayName,
      active: tables.active,
    })
    .from(tables)
    .where(eq(tables.datasourceId, datasourceId))
    .orderBy(asc(tables.schema), asc(tables.name));
}

async function requireSource(executor: Executor, datasourceId: string) {
  const [source] = await executor
    .select({ id: dataSources.id, grantsRevision: dataSources.grantsRevision })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw new NoviError("not-found", "There is no such data source.");
  return source;
}

/** A data source's grants with the revision they are at, as of one moment. */
export function readDataPermissions(
  db: Database,
  checker: AccessChecker,
  datasourceId: string,
): Promise<DataPermissions> {
  return snapshot(db, (executor) => dataPermissionsIn(executor, checker, datasourceId));
}

async function dataPermissionsIn(
  executor: Executor,
  checker: AccessChecker,
  datasourceId: string,
): Promise<DataPermissions> {
  const source = await requireSource(executor, datasourceId);
  const rows = await executor
    .select()
    .from(dataGrants)
    .where(eq(dataGrants.datasourceId, datasourceId));
  const grants = rows.map(toDataGrant);
  const tableIds = [
    ...new Set(
      grants.flatMap((grant) => (grant.scope.kind === "table" ? [grant.scope.tableId] : [])),
    ),
  ];
  // The tables the grants name, gone ones too: a policy on one is still said to be lifted.
  const named =
    tableIds.length === 0
      ? []
      : await executor
          .select({ id: tables.id, schema: tables.schema })
          .from(tables)
          .where(and(eq(tables.datasourceId, datasourceId), inIds(tables.id, tableIds)));
  const byId = new Map(named.map((table) => [table.id, table]));
  const allGroups = await groupSummaries(executor);
  const names = new Map(allGroups.map((group) => [group.id, group]));
  const liftedPolicies: DataPermissions["liftedPolicies"] = [];
  for (const grant of grants) {
    if (grant.rowPolicy === undefined || grant.scope.kind !== "table") continue;
    const table = byId.get(grant.scope.tableId);
    if (!table) continue;
    const lifting = groupsLiftingPolicy(grants, grant, { tableId: table.id, schema: table.schema });
    if (lifting.length === 0) continue;
    liftedPolicies.push({
      groupId: grant.groupId,
      tableId: table.id,
      liftedBy: lifting.flatMap((id) => names.get(id) ?? []),
    });
  }
  return {
    datasourceId,
    revision: source.grantsRevision,
    groups: allGroups,
    grants,
    liftedPolicies,
    overlaps: await groupOverlaps(executor),
    tables: await tableSummaries(executor, checker, datasourceId, tableIds),
    ...(await grantedCounts(executor, datasourceId, grants)),
  };
}

/**
 * How many tables a source holds, in how many schemas, and in each schema
 * its grants name (none for one that is gone): what a screen needs, with
 * the tables the grants name, to say what a change does without reading
 * every table. Counted over the index on source, schema, and name.
 */
async function grantedCounts(
  executor: Executor,
  datasourceId: string,
  grants: readonly DataGrant[],
): Promise<Pick<DataPermissions, "schemas" | "tableCount" | "schemaCount">> {
  const schemaNames = [
    ...new Set(
      grants.flatMap((grant) => (grant.scope.kind === "schema" ? [grant.scope.schema] : [])),
    ),
  ].sort();
  const here = and(eq(tables.datasourceId, datasourceId), eq(tables.active, true));
  const [whole] = await executor
    .select({ tables: count(), schemas: countDistinct(tables.schema) })
    .from(tables)
    .where(here);
  const counted =
    schemaNames.length === 0
      ? []
      : await executor
          .select({ name: tables.schema, tables: count() })
          .from(tables)
          .where(and(here, inTexts(tables.schema, schemaNames)))
          .groupBy(tables.schema);
  const bySchema = new Map(counted.map((row) => [row.name, Number(row.tables)]));
  return {
    schemas: schemaNames.map((name) => ({ name, tableCount: bySchema.get(name) ?? 0 })),
    tableCount: Number(whole?.tables ?? 0),
    schemaCount: Number(whole?.schemas ?? 0),
  };
}

/**
 * The schemas of a source's tables that are there, by name, a part at a
 * time from where the last ended, each with how many tables it holds. The
 * statement walks the index on source, schema, and name from the cursor,
 * and stops once it has counted one schema more than the part holds.
 */
export async function listDataSchemas(
  services: Pick<Services, "db" | "secrets">,
  checker: AccessChecker,
  datasourceId: string,
  input: { q?: string | undefined; cursor?: string | undefined; limit?: number | undefined },
): Promise<{ schemas: SourceSchema[]; nextCursor: string | null }> {
  await requireSource(services.db, datasourceId);
  const parts: KeyPart[] = [{ expr: sql`${tables.schema}`, kind: "text", direction: "asc" }];
  const seal = cursorSeal(services.secrets, checker.subject, `schemas:${datasourceId}`);
  const from = decodeCursor(parts, input.cursor, seal)?.[0];
  const limit = input.limit ?? 50;
  const pattern = input.q === undefined ? undefined : `%${likeLiteral(input.q)}%`;
  const rows = await services.db
    .select({ name: tables.schema, tables: count() })
    .from(tables)
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        eq(tables.active, true),
        isNotNull(tables.schema),
        pattern === undefined ? undefined : ilike(tables.schema, pattern),
        // In the column's own order, as the index holds it and the part is ordered.
        from === undefined ? undefined : gt(tables.schema, String(from)),
      ),
    )
    .groupBy(tables.schema)
    .orderBy(asc(tables.schema))
    .limit(limit + 1);
  const schemas = rows
    .slice(0, limit)
    .flatMap((row) =>
      row.name === null ? [] : [{ name: row.name, tableCount: Number(row.tables) }],
    );
  const last = schemas.at(-1);
  return {
    schemas,
    nextCursor: rows.length > limit && last ? encodeCursor([last.name], seal) : null,
  };
}

/**
 * For each group with members, the other groups that hold all of them and
 * those that hold some, counted from the memberships in one statement: as
 * many rows as pairs of groups that share someone. Administrators, who may
 * do everything whatever the grants, are left out.
 */
async function groupOverlaps(executor: Executor): Promise<DataPermissions["overlaps"]> {
  const rows = rowsOf(
    await executor.execute(sql`
      with m as (
        select distinct group_id, user_id from memberships
        where group_id <> ${ADMIN_GROUP_ID}::uuid
      ),
      sizes as (select group_id, count(*) as size from m group by group_id)
      select a.group_id::text as group_id, b.group_id::text as other,
        count(*) as shared, s.size as size
      from m a
      join m b on a.user_id = b.user_id and a.group_id <> b.group_id
      join sizes s on s.group_id = a.group_id
      group by a.group_id, b.group_id, s.size`),
  );
  const overlaps = new Map<string, { within: string[]; sharing: string[] }>();
  for (const row of rows) {
    const id = String(row.group_id);
    const entry = overlaps.get(id) ?? { within: [], sharing: [] };
    if (Number(row.shared) === Number(row.size)) entry.within.push(String(row.other));
    else entry.sharing.push(String(row.other));
    overlaps.set(id, entry);
  }
  return [...overlaps].map(([groupId, entry]) => ({
    groupId,
    within: entry.within.sort(),
    sharing: entry.sharing.sort(),
  }));
}

/**
 * Checks a row policy against its table: every column it reads must be an
 * active column of the table, read directly (not through a join, a foreign
 * key, or a custom column). User attributes and literals are allowed.
 *
 * Function names and types are checked against the function registry once
 * the query library provides it; until then an unknown function fails when
 * the policy is first applied.
 */
function checkRowPolicy(policy: Expr, columns: ReadonlySet<string>, table: string): void {
  walkExpr(policy, (node) => {
    if (node.type === "custom") {
      throw new NoviError(
        "invalid-request",
        `A row policy on ${table} cannot use a custom column; write the condition over the table's own columns.`,
      );
    }
    if (node.type === "column") {
      if (node.join !== undefined || node.via !== undefined) {
        throw new NoviError(
          "invalid-request",
          `A row policy on ${table} can read only the table's own columns, not those of other tables.`,
        );
      }
      if (!columns.has(node.name)) {
        throw new NoviError(
          "invalid-request",
          `A row policy on ${table} reads the column "${node.name}", which the table does not have.`,
        );
      }
    }
  });
}

/**
 * Replaces the data grants on one data source. Each grant names the source,
 * an existing group (not Administrators), and for a table grant one of the
 * source's tables; a group has at most one grant per scope; a row policy
 * reads only its table's columns.
 */
export async function replaceDataGrants(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  datasourceId: string,
  input: { revision: number; grants: DataGrant[] },
): Promise<DataPermissions> {
  const seen = new Set<string>();
  for (const grant of input.grants) {
    if (grant.datasourceId !== datasourceId) {
      throw new NoviError(
        "invalid-request",
        "Every grant must be on the data source being edited.",
      );
    }
    const key = JSON.stringify([grant.groupId, grant.scope]);
    if (seen.has(key)) {
      throw new NoviError(
        "invalid-request",
        "A group has two grants on the same part of the source.",
      );
    }
    seen.add(key);
  }
  return transaction(services.db, async (tx) => {
    await requireSource(tx, datasourceId);
    await requireGroups(
      tx,
      input.grants.map((grant) => grant.groupId),
    );
    const tableIds = [
      ...new Set(
        input.grants.flatMap((grant) =>
          grant.scope.kind === "table" ? [grant.scope.tableId] : [],
        ),
      ),
    ];
    const tableRows =
      tableIds.length === 0
        ? []
        : await tx
            .select({ id: tables.id, name: tables.name, datasourceId: tables.datasourceId })
            .from(tables)
            .where(inIds(tables.id, tableIds));
    const tableById = new Map(tableRows.map((row) => [row.id, row]));
    for (const id of tableIds) {
      if (tableById.get(id)?.datasourceId !== datasourceId) {
        throw new NoviError(
          "invalid-request",
          "A grant names a table that is not in this data source.",
        );
      }
    }
    const policyTables = [
      ...new Set(
        input.grants.flatMap((grant) =>
          grant.rowPolicy !== undefined && grant.scope.kind === "table"
            ? [grant.scope.tableId]
            : [],
        ),
      ),
    ];
    const columnRows =
      policyTables.length === 0
        ? []
        : await tx
            .select({ tableId: fields.tableId, name: fields.name })
            .from(fields)
            .where(and(inIds(fields.tableId, policyTables), eq(fields.active, true)));
    for (const grant of input.grants) {
      if (grant.rowPolicy === undefined || grant.scope.kind !== "table") continue;
      const tableId = grant.scope.tableId;
      const columns = new Set(
        columnRows.filter((row) => row.tableId === tableId).map((row) => row.name),
      );
      checkRowPolicy(grant.rowPolicy, columns, tableById.get(tableId)?.name ?? "this table");
    }

    const bumped = await tx
      .update(dataSources)
      .set({ grantsRevision: sql`${dataSources.grantsRevision} + 1` })
      .where(and(eq(dataSources.id, datasourceId), eq(dataSources.grantsRevision, input.revision)))
      .returning({ id: dataSources.id });
    if (bumped.length === 0) {
      throw new NoviError(
        "conflict",
        "Someone changed these permissions while you were editing. Reload them and make your changes again.",
      );
    }
    await tx.delete(dataGrants).where(eq(dataGrants.datasourceId, datasourceId));
    if (input.grants.length > 0) {
      await tx.insert(dataGrants).values(
        input.grants.map((grant) => ({
          id: newId(services.clock.now().getTime()),
          groupId: grant.groupId,
          datasourceId,
          scope: grant.scope.kind,
          schema: grant.scope.kind === "schema" ? grant.scope.schema : null,
          tableId: grant.scope.kind === "table" ? grant.scope.tableId : null,
          level: grant.level,
          native: grant.native ?? false,
          rowPolicy: grant.rowPolicy ?? null,
        })),
      );
    }
    await audit(services, tx, actor, {
      action: "permissions.replace-data",
      entityType: "datasource",
      entityId: datasourceId,
      details: {
        grants: input.grants.length,
        rowPolicies: input.grants.filter((grant) => grant.rowPolicy !== undefined).length,
      },
    });
    return dataPermissionsIn(tx, checker, datasourceId);
  });
}

/**
 * Says which tables' row policies cannot be applied with a person's
 * attributes, and why, by table id. The pipeline provides it, since it is
 * what applies policies to a run.
 */
export type PolicyCheck = (
  datasourceId: string,
  limited: readonly { tableId: string; policies: Expr[] }[],
  attributes: UserAttributes,
) => Promise<Map<string, string>>;

/**
 * What one person may do with each table of a data source, and which of
 * their groups make it so: `core`'s `explainTableAccess`, over the grants
 * the access module decides with, so the explanation is the decision. A
 * policy that limits their rows is tried with their attributes
 * (`policyCheck`), so a table whose runs would be refused says so. It
 * says whether they are active: a deactivated person's requests are all
 * refused, whatever their groups give.
 */
export async function explainAccess(
  executor: Executor,
  datasourceId: string,
  userId: string,
  policyCheck: PolicyCheck,
): Promise<EffectiveAccess> {
  await requireSource(executor, datasourceId);
  const [found] = await executor
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      active: users.active,
      attributes: users.attributes,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!found) throw new NoviError("not-found", "There is no such person.");
  const { attributes, ...user } = found;
  const memberRows = await executor
    .select({ groupId: memberships.groupId })
    .from(memberships)
    .where(eq(memberships.userId, userId));
  const groupIds = new Set([EVERYONE_GROUP_ID, ...memberRows.map((row) => row.groupId)]);
  const isAdmin = groupIds.has(ADMIN_GROUP_ID);
  const groupList = await groupSummaries(executor, groupIds);
  /** Groups by id, in the order the screens list them. */
  const named = (ids: readonly string[]) => groupList.filter((group) => ids.includes(group.id));
  const rows = await executor
    .select()
    .from(dataGrants)
    .where(eq(dataGrants.datasourceId, datasourceId));
  const grants = rows.map(toDataGrant);
  const tableList = (await sourceTables(executor, datasourceId)).filter((table) => table.active);

  /** The tables whose rows policies limit for this person, with those policies. */
  const limited: { tableId: string; policies: Expr[] }[] = [];
  const explained = tableList.map((table) => {
    const base = {
      tableId: table.id,
      schema: table.schema,
      name: table.name,
      displayName: table.displayName,
    };
    if (isAdmin) {
      const admins = named([ADMIN_GROUP_ID]);
      return {
        ...base,
        level: "query" as const,
        levelBy: admins,
        rows: "all" as const,
        rowsBy: admins,
      };
    }
    const access = explainTableAccess(grants, groupIds, datasourceId, {
      tableId: table.id,
      schema: table.schema,
    });
    if (access.level !== "none" && access.rows !== "all") {
      limited.push({ tableId: table.id, policies: access.rows });
    }
    return {
      ...base,
      level: access.level,
      levelBy: named(access.levelBy),
      rows:
        access.level === "none"
          ? ("none" as const)
          : access.rows === "all"
            ? ("all" as const)
            : ("limited" as const),
      rowsBy: named(access.rowsBy),
    };
  });
  const problems = await policyCheck(datasourceId, limited, attributes);
  const tablesAccess = explained.map((table) => ({
    ...table,
    problem: problems.get(table.tableId) ?? null,
  }));

  return {
    user: { ...user, isAdmin },
    groups: groupList,
    source: isAdmin
      ? { level: "query", native: true }
      : resolveSourceAccess(grants, groupIds, datasourceId),
    tables: tablesAccess,
  };
}

/** Writes Everyone's grant on a new data source, from the choice made when adding it. */
export async function writeInitialGrant(
  executor: Executor,
  datasourceId: string,
  access: "query" | "view" | "none",
  now: Date,
): Promise<void> {
  if (access === "none") return;
  await executor.insert(dataGrants).values({
    id: newId(now.getTime()),
    groupId: EVERYONE_GROUP_ID,
    datasourceId,
    scope: "source",
    level: access,
    native: false,
  });
}
