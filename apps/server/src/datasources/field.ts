import { baseTypeSchema, type Field, temporalStorageSchema } from "@novi/core";
import type { fields } from "../db/schema.ts";

/** Describe a stored field without loading the routes and access checks that use the query pipeline. */
export function describeField(row: typeof fields.$inferSelect): Field {
  const baseType = baseTypeSchema.safeParse(row.baseType);
  const storage = temporalStorageSchema.safeParse(row.temporalStorage);
  return {
    id: row.id,
    name: row.name,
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
