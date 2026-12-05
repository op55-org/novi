import type { IntrospectedTable } from "@novi/connectors";
import { type FieldEdit, isNoviError, newId, type TableEdit } from "@novi/core";
import { and, eq, notInArray } from "drizzle-orm";
import type { Executor } from "../db/database.ts";
import { dataSources, fields, tables } from "../db/schema.ts";
import { queueProfile } from "../pipeline/profile.ts";
import type { Services } from "../services.ts";
import { advanceMetadataGeneration } from "./metadata.ts";
import { humanize, inferSemanticType } from "./naming.ts";

/**
 * Sync: read a data source's tables and columns from its driver and record
 * them. New tables and fields get a humanized display name and an inferred
 * semantic type. Tables and fields that disappear are marked inactive; one
 * that returns under the same name is the same row, with its metadata and
 * grants. What an administrator edited is never overwritten.
 */

/** How long one sync job may run before it is stopped. */
export const SYNC_JOB_TIMEOUT_MS = 15 * 60_000;

/** At most this many tables are read from one source; the rest wait for a narrower schema filter. */
const MAX_TABLES = 10_000;

const edited = <T extends string>(list: readonly string[], property: T) => list.includes(property);

/**
 * Records what introspection found, in one transaction. When a table or
 * field appeared, went, or changed shape, the source's metadata generation
 * is raised, so results cached for the older shape are not served.
 */
export async function applyIntrospection(
  executor: Executor,
  now: Date,
  datasourceId: string,
  found: readonly IntrospectedTable[],
): Promise<{ tables: number; fields: number; changed: boolean }> {
  const existing = await executor
    .select()
    .from(tables)
    .where(eq(tables.datasourceId, datasourceId));
  const key = (schema: string | null, name: string) => JSON.stringify([schema, name]);
  const byKey = new Map(existing.map((row) => [key(row.schema, row.name), row]));
  const seenTableIds: string[] = [];
  let fieldCount = 0;
  let changed = false;

  for (const table of found) {
    const prior = byKey.get(key(table.schema, table.name));
    const tableId = prior?.id ?? newId(now.getTime());
    seenTableIds.push(tableId);
    if (prior) {
      if (!prior.active || prior.kind !== table.kind) changed = true;
      await executor
        .update(tables)
        .set({
          kind: table.kind,
          rowEstimate: table.rowEstimate,
          partitionKey: table.partitionKey,
          sortKey: table.sortKey,
          active: true,
          ...(table.description !== null && !edited<TableEdit>(prior.edited, "description")
            ? { description: table.description }
            : {}),
          found: { description: table.description },
          updatedAt: now,
        })
        .where(eq(tables.id, tableId));
    } else {
      changed = true;
      await executor.insert(tables).values({
        id: tableId,
        datasourceId,
        schema: table.schema,
        name: table.name,
        displayName: humanize(table.name),
        description: table.description,
        kind: table.kind,
        visible: true,
        active: true,
        rowEstimate: table.rowEstimate,
        partitionKey: table.partitionKey,
        sortKey: table.sortKey,
        edited: [],
        found: { description: table.description },
        createdAt: now,
        updatedAt: now,
      });
    }
    const columns = await applyColumns(executor, now, tableId, table);
    fieldCount += columns.count;
    if (columns.changed) changed = true;
  }

  const gone = await executor
    .update(tables)
    .set({ active: false, updatedAt: now })
    .where(
      and(
        eq(tables.datasourceId, datasourceId),
        eq(tables.active, true),
        ...(seenTableIds.length > 0 ? [notInArray(tables.id, seenTableIds)] : []),
      ),
    )
    .returning({ id: tables.id });
  if (gone.length > 0) changed = true;
  if (changed) await advanceMetadataGeneration(executor, datasourceId);
  return { tables: found.length, fields: fieldCount, changed };
}

/** Records a table's columns; says how many, and whether any appeared, went, or changed. */
async function applyColumns(
  executor: Executor,
  now: Date,
  tableId: string,
  table: IntrospectedTable,
): Promise<{ count: number; changed: boolean }> {
  const existing = await executor.select().from(fields).where(eq(fields.tableId, tableId));
  const byName = new Map(existing.map((row) => [row.name, row]));
  const keys = new Map(table.foreignKeys.map((fk) => [fk.column, fk]));
  const seen: string[] = [];
  let changed = false;

  for (const column of table.columns) {
    const reference = keys.get(column.name);
    const foreignKey = reference
      ? {
          schema: reference.references.schema,
          table: reference.references.table,
          column: reference.references.column,
          declaredBy: "database" as const,
          enforced: reference.enforced,
        }
      : null;
    const inferred = inferSemanticType({
      name: column.name,
      baseType: column.baseType,
      // A key the engine only declares still names its rows.
      primaryKey: column.primaryKey || column.declaredPrimaryKey,
      foreignKey: reference !== undefined,
    });
    const found = {
      description: column.description,
      temporalStorage: column.temporalStorage,
      foreignKey: reference ? { ...reference.references, enforced: reference.enforced } : null,
    };
    const prior = byName.get(column.name);
    if (prior) {
      seen.push(prior.id);
      const own = prior.edited;
      if (
        !prior.active ||
        prior.databaseType !== column.databaseType ||
        prior.baseType !== column.baseType ||
        prior.position !== column.position ||
        prior.nullable !== column.nullable ||
        prior.primaryKey !== column.primaryKey ||
        prior.declaredPrimaryKey !== column.declaredPrimaryKey ||
        (!edited<FieldEdit>(own, "temporalStorage") &&
          prior.temporalStorage !== column.temporalStorage) ||
        (!edited<FieldEdit>(own, "foreignKey") &&
          JSON.stringify(prior.foreignKey) !== JSON.stringify(foreignKey))
      ) {
        changed = true;
      }
      await executor
        .update(fields)
        .set({
          databaseType: column.databaseType,
          baseType: column.baseType,
          nullable: column.nullable,
          primaryKey: column.primaryKey,
          declaredPrimaryKey: column.declaredPrimaryKey,
          position: column.position,
          active: true,
          ...(edited<FieldEdit>(own, "temporalStorage")
            ? {}
            : { temporalStorage: column.temporalStorage }),
          ...(edited<FieldEdit>(own, "semanticType") ? {} : { semanticType: inferred }),
          ...(edited<FieldEdit>(own, "foreignKey") ? {} : { foreignKey }),
          ...(column.description !== null && !edited<FieldEdit>(own, "description")
            ? { description: column.description }
            : {}),
          found,
          updatedAt: now,
        })
        .where(eq(fields.id, prior.id));
    } else {
      changed = true;
      const id = newId(now.getTime());
      seen.push(id);
      await executor.insert(fields).values({
        id,
        tableId,
        name: column.name,
        displayName: humanize(column.name),
        description: column.description,
        databaseType: column.databaseType,
        baseType: column.baseType,
        semanticType: inferred,
        temporalStorage: column.temporalStorage,
        position: column.position,
        nullable: column.nullable,
        primaryKey: column.primaryKey,
        declaredPrimaryKey: column.declaredPrimaryKey,
        foreignKey,
        visibility: "visible",
        display: null,
        fingerprint: null,
        active: true,
        edited: [],
        found,
        createdAt: now,
        updatedAt: now,
      });
    }
  }
  const gone = await executor
    .update(fields)
    .set({ active: false, updatedAt: now })
    .where(
      and(
        eq(fields.tableId, tableId),
        eq(fields.active, true),
        ...(seen.length > 0 ? [notInArray(fields.id, seen)] : []),
      ),
    )
    .returning({ id: fields.id });
  return { count: table.columns.length, changed: changed || gone.length > 0 };
}

/**
 * Syncs one data source: marks it running, introspects it, records what it
 * found, and marks it done or failed with a message an administrator can
 * act on. A failure is rethrown, so the job is retried.
 */
export async function syncDatasource(
  services: Services,
  datasourceId: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> {
  const started = services.clock.now();
  const updated = await services.db
    .update(dataSources)
    .set({ syncStatus: "running", syncStartedAt: started })
    .where(eq(dataSources.id, datasourceId))
    .returning({ id: dataSources.id });
  if (updated.length === 0) return; // Deleted since the job was queued.
  try {
    const pool = await services.connections.lease(datasourceId);
    const found: IntrospectedTable[] = [];
    try {
      for await (const batch of pool.connection.introspect(
        options.signal ? { signal: options.signal } : {},
      )) {
        found.push(...batch);
        if (found.length > MAX_TABLES) {
          found.length = MAX_TABLES;
          services.logger.warn(
            "A data source has more tables than sync reads; the rest were skipped.",
            {
              datasourceId,
              limit: MAX_TABLES,
            },
          );
          break;
        }
      }
    } finally {
      pool.release();
    }
    const counts = await services.db.transaction((tx) =>
      applyIntrospection(tx, services.clock.now(), datasourceId, found),
    );
    await services.db
      .update(dataSources)
      .set({ syncStatus: "ok", lastSyncedAt: services.clock.now(), lastSyncError: null })
      .where(eq(dataSources.id, datasourceId));
    services.logger.info("Synced a data source.", { datasourceId, ...counts });
    await queueProfile(services, services.db, datasourceId);
  } catch (error) {
    const message = isNoviError(error)
      ? error.message
      : "Sync failed unexpectedly; the server log has details.";
    await services.db
      .update(dataSources)
      .set({ syncStatus: "failed", lastSyncError: message })
      .where(eq(dataSources.id, datasourceId));
    throw error;
  }
}

/** Queues a sync for each source whose interval has passed since its last attempt. */
export async function queueDueSyncs(services: Services): Promise<void> {
  const now = services.clock.now().getTime();
  const sources = await services.db
    .select({
      id: dataSources.id,
      interval: dataSources.syncIntervalMinutes,
      startedAt: dataSources.syncStartedAt,
    })
    .from(dataSources);
  for (const source of sources) {
    const due =
      source.startedAt === null || source.startedAt.getTime() + source.interval * 60_000 <= now;
    if (due) await queueSync(services, services.db, source.id);
  }
}

/** The key that keeps one sync of a source waiting or running at a time. */
export const syncKey = (datasourceId: string) => `sync:${datasourceId}`;

/**
 * Queues a sync of one source now, unless one is already waiting or
 * running. Returns the new job's id, or null when one was already there.
 */
export async function queueSync(
  services: Pick<Services, "jobs">,
  executor: Executor,
  datasourceId: string,
): Promise<string | null> {
  return services.jobs.enqueue(executor, {
    kind: "sync",
    payload: { datasourceId },
    dedupeKey: syncKey(datasourceId),
  });
}
