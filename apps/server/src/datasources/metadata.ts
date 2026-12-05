import {
  baseTypeSchema,
  type Field,
  type FieldDisplay,
  type FieldRef,
  type FieldVisibility,
  NoviError,
  type TableMetadata,
  type TemporalStorage,
  temporalStorageSchema,
} from "@novi/core";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type AccessChecker, dataAllows } from "../access/checker.ts";
import type { Executor } from "../db/database.ts";
import { dataSources, fields, tables } from "../db/schema.ts";
import { audit } from "../services/audit.ts";
import type { Actor, Services } from "../services.ts";

/**
 * Metadata as people see it: the active tables of a source that their data
 * grants let them see (`view` or more), with all their fields. Visibility
 * of fields tidies the builder; it does not protect data, so every field of
 * a table one may see is listed.
 */

type TableRow = typeof tables.$inferSelect;
type FieldRow = typeof fields.$inferSelect;

export function describeField(row: FieldRow): Field {
  const baseType = baseTypeSchema.safeParse(row.baseType);
  const storage = temporalStorageSchema.safeParse(row.temporalStorage);
  return {
    id: row.id,
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    databaseType: row.databaseType,
    baseType: baseType.success ? baseType.data : "unknown",
    semanticType: row.semanticType,
    temporalStorage: storage.success ? storage.data : null,
    position: row.position,
    nullable: row.nullable,
    primaryKey: row.primaryKey,
    declaredPrimaryKey: row.declaredPrimaryKey,
    foreignKey: row.foreignKey,
    visibility: row.visibility,
    display: row.display,
    fingerprint: row.fingerprint,
    active: row.active,
  };
}

function describeTable(
  row: TableRow,
  fieldRows: FieldRow[],
  access: TableMetadata["access"],
): TableMetadata {
  return {
    id: row.id,
    datasourceId: row.datasourceId,
    schema: row.schema,
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    kind: row.kind,
    visible: row.visible,
    active: row.active,
    rowEstimate: row.rowEstimate,
    partitionKey: row.partitionKey,
    sortKey: row.sortKey,
    fields: fieldRows.sort((a, b) => a.position - b.position).map(describeField),
    access,
  };
}

async function fieldsOf(executor: Executor, tableIds: string[]): Promise<Map<string, FieldRow[]>> {
  const byTable = new Map<string, FieldRow[]>();
  if (tableIds.length === 0) return byTable;
  const rows = await executor
    .select()
    .from(fields)
    .where(and(inArray(fields.tableId, tableIds), eq(fields.active, true)))
    .orderBy(asc(fields.position));
  for (const row of rows) {
    const list = byTable.get(row.tableId) ?? [];
    list.push(row);
    byTable.set(row.tableId, list);
  }
  return byTable;
}

/** The tables of a source the subject may see, with their fields and the subject's access. */
export async function sourceMetadata(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  datasourceId: string,
): Promise<TableMetadata[]> {
  const [source] = await services.db
    .select({ id: dataSources.id })
    .from(dataSources)
    .where(eq(dataSources.id, datasourceId));
  if (!source) throw new NoviError("not-found", "There is no such data source.");
  if (!(await checker.hasAnyDataAccess(datasourceId))) {
    throw new NoviError("forbidden", "You do not have access to this data source.");
  }
  const tableRows = await services.db
    .select()
    .from(tables)
    .where(and(eq(tables.datasourceId, datasourceId), eq(tables.active, true)))
    .orderBy(asc(tables.schema), asc(tables.name));
  const visible: { row: TableRow; access: TableMetadata["access"] }[] = [];
  for (const row of tableRows) {
    const access = await checker.tableAccess(datasourceId, { tableId: row.id, schema: row.schema });
    if (!dataAllows(access.level, "view")) continue;
    visible.push({ row, access: { level: access.level, rowsLimited: access.rows !== "all" } });
  }
  const byTable = await fieldsOf(
    services.db,
    visible.map((entry) => entry.row.id),
  );
  const seen = new Set(visible.map(({ row }) => JSON.stringify([row.schema, row.name])));
  return visible.map(({ row, access }) =>
    shownTo(describeTable(row, byTable.get(row.id) ?? [], access), seen),
  );
}

/**
 * A table as a person may see it. Its fields' profiles are made from all
 * rows, so someone whose rows of it are limited gets none (no smallest,
 * largest, or distinct values); a foreign key to a table they may not see
 * is left out, so it does not name that table.
 */
function shownTo(table: TableMetadata, visible: ReadonlySet<string>): TableMetadata {
  return {
    ...table,
    fields: table.fields.map((field) => {
      const reference = field.foreignKey;
      const hidden =
        reference !== null && !visible.has(JSON.stringify([reference.schema, reference.table]));
      return {
        ...field,
        ...(table.access.rowsLimited ? { fingerprint: null } : {}),
        ...(hidden ? { foreignKey: null } : {}),
      };
    }),
  };
}

/** Raises a source's metadata generation: what its tables and fields are has changed. */
export async function advanceMetadataGeneration(
  executor: Executor,
  datasourceId: string,
): Promise<void> {
  await executor
    .update(dataSources)
    .set({ metadataGeneration: sql`${dataSources.metadataGeneration} + 1` })
    .where(eq(dataSources.id, datasourceId));
}

const withEdits = (current: readonly string[], changed: readonly string[]) => [
  ...new Set([...current, ...changed]),
];

/** An administrator's changes to how a table is presented, which sync then leaves alone. */
export async function updateTable(
  services: Services,
  checker: AccessChecker,
  actor: Actor,
  id: string,
  changes: { displayName?: string; description?: string | null; visible?: boolean },
): Promise<TableMetadata> {
  const [current] = await services.db.select().from(tables).where(eq(tables.id, id));
  if (!current) throw new NoviError("not-found", "There is no such table.");
  const changed = Object.keys(changes);
  const row = await services.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(tables)
      .set({
        ...changes,
        edited: withEdits(current.edited, changed),
        updatedAt: services.clock.now(),
      })
      .where(eq(tables.id, id))
      .returning();
    await advanceMetadataGeneration(tx, current.datasourceId);
    await audit(services, tx, actor, {
      action: "table.update",
      entityType: "table",
      entityId: id,
      details: { changed },
    });
    return updated!;
  });
  const access = await checker.tableAccess(row.datasourceId, {
    tableId: row.id,
    schema: row.schema,
  });
  const byTable = await fieldsOf(services.db, [row.id]);
  return describeTable(row, byTable.get(row.id) ?? [], {
    level: access.level,
    rowsLimited: access.rows !== "all",
  });
}

/** An administrator's changes to what Novi says about a field, which sync then leaves alone. */
export async function updateField(
  services: Services,
  actor: Actor,
  id: string,
  changes: {
    displayName?: string;
    description?: string | null;
    semanticType?: string | null;
    visibility?: FieldVisibility;
    display?: FieldDisplay | null;
    temporalStorage?: TemporalStorage | null;
    foreignKey?: FieldRef | null;
  },
): Promise<Field> {
  const [current] = await services.db.select().from(fields).where(eq(fields.id, id));
  if (!current) throw new NoviError("not-found", "There is no such field.");
  const { foreignKey, ...rest } = changes;
  const changed = Object.keys(changes);
  const row = await services.db.transaction(async (tx) => {
    const [updated] = await tx
      .update(fields)
      .set({
        ...rest,
        ...(foreignKey !== undefined
          ? {
              foreignKey:
                foreignKey === null ? null : { ...foreignKey, declaredBy: "admin" as const },
            }
          : {}),
        edited: withEdits(current.edited, changed),
        updatedAt: services.clock.now(),
      })
      .where(eq(fields.id, id))
      .returning();
    const [owner] = await tx
      .select({ datasourceId: tables.datasourceId })
      .from(tables)
      .where(eq(tables.id, current.tableId));
    if (owner) await advanceMetadataGeneration(tx, owner.datasourceId);
    await audit(services, tx, actor, {
      action: "field.update",
      entityType: "field",
      entityId: id,
      details: { changed },
    });
    return updated!;
  });
  return describeField(row);
}
