import { setImmediate as nextTurn } from "node:timers/promises";
import {
  ADMIN_GROUP_ID,
  type ContentGrant,
  type ContentPermissions,
  checkGrantTables,
  type DataGrant,
  DataGrantIndex,
  type DataPermissions,
  type EffectiveAccess,
  EVERYONE_GROUP_ID,
  type Expr,
  explainTableAccess,
  type GroupSummary,
  type MissingPlaces,
  NoviError,
  newId,
  ROOT_COLLECTION_ID,
  resolveSourceAccess,
  type SourceSchema,
  type UserAttributes,
} from "@novi/core";
import { uncomputable } from "@novi/query";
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
import { loadRelations } from "../pipeline/metadata.ts";
import { policyOptions } from "../pipeline/policies.ts";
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

/** Holds the groups as they are until the replace is done: one being deleted is waited for. */
async function holdGroups(tx: Executor, ids: Iterable<string>): Promise<void> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return;
  await tx
    .select({ id: groups.id })
    .from(groups)
    .where(inIds(groups.id, wanted))
    .orderBy(asc(groups.id))
    .for("key share");
}

const CHANGED_MEANWHILE =
  "Someone changed these permissions while you were editing. Reload them and make your changes again.";

/**
 * Raises the revision of everything a group has grants on, as its deletion
 * takes them: whoever still shows them meets a conflict, not the refusal of
 * a group that is gone. Holds the group, so no grant to it comes meanwhile.
 */
export async function raiseGroupGrants(tx: Executor, groupId: string, now: Date): Promise<void> {
  await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, groupId)).for("update");
  const sources = await tx
    .selectDistinct({ id: dataGrants.datasourceId })
    .from(dataGrants)
    .where(eq(dataGrants.groupId, groupId))
    .orderBy(asc(dataGrants.datasourceId));
  for (const { id } of sources) {
    await tx
      .update(dataSources)
      .set({ grantsRevision: sql`${dataSources.grantsRevision} + 1` })
      .where(eq(dataSources.id, id));
  }
  const [content] = await tx
    .select({ id: contentGrants.collectionId })
    .from(contentGrants)
    .where(eq(contentGrants.groupId, groupId))
    .limit(1);
  if (!content) return;
  // Not raised where a replace just raised it: that one names no grant of the group, which is held.
  const revision = await readCounter(tx, CONTENT_GRANTS_REVISION);
  await bumpCounter(tx, CONTENT_GRANTS_REVISION, revision, now);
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
    const there = new Set(found.map((group) => group.id));
    const missing: MissingPlaces = {
      groups: wanted.filter((id) => !there.has(id)),
      collections: [],
    };
    throw new NoviError("invalid-request", "A grant names a group that does not exist.", {
      details: { missing },
    });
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
    const groupIds = input.grants.map((grant) => grant.groupId);
    await holdGroups(tx, groupIds);
    // First: what is wrong with grants read before someone's change may be that change.
    if (!(await bumpCounter(tx, CONTENT_GRANTS_REVISION, input.revision, services.clock.now()))) {
      throw new NoviError("conflict", CHANGED_MEANWHILE);
    }
    await requireGroups(tx, groupIds);
    const collectionIds = [...new Set(input.grants.map((grant) => grant.collectionId))];
    const nodes = await loadCollectionNodes(tx, collectionIds);
    const gone = collectionIds.filter((id) => pathOf(nodes, id).length === 0);
    if (gone.length > 0) {
      const missing: MissingPlaces = { groups: [], collections: gone };
      throw new NoviError("invalid-request", "A grant names a collection that does not exist.", {
        details: { missing },
      });
    }
    for (const id of collectionIds) {
      const path = pathOf(nodes, id);
      if (path.at(-1)?.ownerId !== null) {
        throw new NoviError(
          "invalid-request",
          "Personal collections belong to their owner; they take no grants.",
        );
      }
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
    .select({
      id: dataSources.id,
      engine: dataSources.engine,
      grantsRevision: dataSources.grantsRevision,
    })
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
  return {
    datasourceId,
    revision: source.grantsRevision,
    groups: await groupSummaries(executor),
    grants,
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
 * Sets read, and visits made in counting them, before others' requests have
 * a turn (`groupOverlaps`): a millisecond or two of either.
 */
const SETS_AT_ONCE = 500;
const VISITS_AT_ONCE = 250_000;

/**
 * For each group that shares someone with another, the other groups that
 * hold all of its members and those that hold some. The group Administrators
 * is left out: its people may do everything whatever the grants. Which
 * people are in which groups matters only by the sets of groups there are: a
 * group is within another that is in every set it is in. So the database
 * gives each set once, and each of a set's groups visits all of it: the work
 * here is each set's size squared, together, and putting in order what each
 * group met. Groups that share nobody cost nothing for each other. The groups
 * and the sets, which name them by their places, come from one statement, so
 * no change of a membership can come between them.
 */
async function groupOverlaps(executor: Executor): Promise<DataPermissions["overlaps"]> {
  const rows = rowsOf(
    await executor.execute(sql`
      with held as (
        select ${memberships.userId} as person, ${memberships.groupId} as id,
          dense_rank() over (order by ${memberships.groupId}) - 1 as place
        from ${memberships} where ${memberships.groupId} <> ${ADMIN_GROUP_ID}::uuid
      ),
      numbered as (
        select places, (row_number() over () - 1) / ${SETS_AT_ONCE} as part
        from (select distinct array_agg(distinct place) as places
          from held group by person) as each_set
      )
      select 'ids' as what, json_agg(id order by place)::text as list
        from (select distinct id, place from held) as each_group
      union all
      select 'sets', json_agg(places)::text from numbered group by part`),
  );
  const ids = JSON.parse(String(rows.find((row) => row.what === "ids")?.list ?? "[]")) as string[];
  const setsOf = ids.map((): number[][] => []);
  for (const { what, list } of rows) {
    if (what !== "sets") continue;
    for (const set of JSON.parse(String(list)) as number[][]) {
      for (const place of set) setsOf[place]?.push(set);
    }
    await nextTurn();
  }
  // A group that shares nobody is not listed, so the places told are among those that are.
  const listed = [...ids.keys()].filter((place) => setsOf[place]?.some((set) => set.length > 1));
  const told = new Uint32Array(ids.length);
  for (const [at, place] of listed.entries()) told[place] = at;

  const overlaps: DataPermissions["overlaps"] = [];
  /** In how many of one group's sets each other is: zero again after each group. */
  const seen = new Uint32Array(ids.length);
  let visits = 0;
  for (const own of listed) {
    const mine = setsOf[own] ?? [];
    const met: number[] = [];
    for (const set of mine) {
      for (const place of set) {
        const before = seen[place] ?? 0;
        if (before === 0) met.push(place);
        seen[place] = before + 1;
      }
      visits += set.length;
      if (visits > VISITS_AT_ONCE) {
        visits = 0;
        await nextTurn();
      }
    }
    const within: number[] = [];
    const sharing: number[] = [];
    for (const place of Uint32Array.from(met).sort()) {
      if (place !== own) (seen[place] === mine.length ? within : sharing).push(told[place] ?? 0);
      seen[place] = 0;
    }
    overlaps.push({ groupId: ids[own] ?? "", within, sharing });
  }
  return overlaps;
}

/** Data grants written by one statement, which takes at most 65,535 parameters: nine a grant. */
const GRANT_BATCH = 1000;

/**
 * Replaces the data grants on one data source. Each grant names the source,
 * an existing group (not Administrators), and for a table grant one of the
 * source's tables; a group has at most one grant per scope; a row policy
 * reads only its table's columns, and calls only what the source's engine
 * can compute.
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
    const source = await requireSource(tx, datasourceId);
    const groupIds = input.grants.map((grant) => grant.groupId);
    await holdGroups(tx, groupIds);
    // First: what is wrong with grants read before someone's change may be that change.
    const bumped = await tx
      .update(dataSources)
      .set({ grantsRevision: sql`${dataSources.grantsRevision} + 1` })
      .where(and(eq(dataSources.id, datasourceId), eq(dataSources.grantsRevision, input.revision)))
      .returning({ id: dataSources.id });
    if (bumped.length === 0) {
      throw new NoviError("conflict", CHANGED_MEANWHILE);
    }
    await requireGroups(tx, groupIds);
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
    const columns = new Map<string, string[]>(policyTables.map((id) => [id, []]));
    for (const row of columnRows) columns.get(row.tableId)?.push(row.name);
    checkGrantTables(datasourceId, input.grants, tableById, (id) => columns.get(id) ?? []);
    // Applied, a policy the engine cannot compute would refuse every run of the people it limits.
    const relations = await loadRelations(tx, datasourceId, policyTables);
    const options = policyOptions(services, source.engine);
    for (const { groupId, rowPolicy, scope } of input.grants) {
      const table = scope.kind === "table" ? relations.get(scope.tableId) : undefined;
      if (rowPolicy === undefined || table === undefined) continue;
      const problem = uncomputable(rowPolicy, table.relation, options);
      if (problem === undefined) continue;
      const [group] = await groupSummaries(tx, [groupId]);
      throw new NoviError(
        "invalid-request",
        `The row policy of ${group?.name ?? "a group"} on ${table.displayName} cannot be saved: ${problem} Change that condition or remove it, then save again.`,
      );
    }

    await tx.delete(dataGrants).where(eq(dataGrants.datasourceId, datasourceId));
    for (let from = 0; from < input.grants.length; from += GRANT_BATCH) {
      await tx.insert(dataGrants).values(
        input.grants.slice(from, from + GRANT_BATCH).map((grant) => ({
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
  // Their own groups' alone: each table is judged by going through all of these.
  const rows = await executor
    .select()
    .from(dataGrants)
    .where(
      and(eq(dataGrants.datasourceId, datasourceId), inIds(dataGrants.groupId, [...groupIds])),
    );
  const grants = new DataGrantIndex(rows.map(toDataGrant));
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
