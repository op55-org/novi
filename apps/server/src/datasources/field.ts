import { baseTypeSchema, type Field, temporalStorageSchema } from "@novi/core";
import type { fields } from "../db/schema.ts";

/** Describe a stored field without loading the routes and access checks that use the query pipeline. */
export function describeField(row: typeof fields.$inferSelect): Field {
  const baseType = baseTypeSchema.safeParse(row.baseType);
  const storage = temporalStorageSchema.safeParse(row.temporalStorage);
  return {
    id: row.id,
    name: row.name,
    ...(row.found.storedAs === undefined ? {} : { storedAs: row.found.storedAs }),
    displayName: row.displayName,
    description: row.description,
    databaseType: row.databaseType,
    ...(row.found.exactGrouping ? { exactGrouping: row.found.exactGrouping } : {}),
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

/**
 * The field each column of an uploaded file is, among those stored for its table. In the copy a
 * name is one whatever the case of its letters, so a file that heads `qty` as `QTY` brings the
 * same column: what is saved about the field, and every question, filter, row policy and link
 * naming it, goes on. The field keeps its name, and its `storedAs` is the copy's spelling. A
 * field in use comes before one that left the table.
 */
export function uploadedFields<T extends { name: string; active: boolean }>(rows: readonly T[]) {
  const exact = new Map(rows.map((row) => [row.name, row]));
  const inAnyCase = new Map<string, T>();
  for (const row of rows) {
    const key = row.name.toLowerCase();
    if (row.active || !inAnyCase.has(key)) inAnyCase.set(key, row);
  }
  return (name: string): T | undefined => {
    const found = inAnyCase.get(name.toLowerCase());
    return found?.active ? found : (exact.get(name) ?? found);
  };
}
