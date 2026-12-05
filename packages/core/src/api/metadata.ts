import { z } from "zod";
import { dataLevelSchema } from "../access.ts";
import { idSchema } from "../ids.ts";
import {
  fieldRefSchema,
  fieldSchema,
  fieldVisibilitySchema,
  type RelationInfo,
  type TableWithFields,
  tableWithFieldsSchema,
  temporalStorageSchema,
} from "../metadata.ts";
import { defineRoute } from "../route.ts";
import { fieldDisplaySchema, semanticTypeSchema } from "../types.ts";
import { descriptionSchema, entityNameSchema, idParamsSchema } from "./common.ts";

/**
 * The tables and fields of a data source, limited to those a person's data
 * grants let them see, and the administrators' edits to them. The web app
 * builds its `MetadataProvider` from this with `toRelationInfo`.
 */

/** A table with its fields and what the person may do with it. */
export const tableMetadataSchema = tableWithFieldsSchema.extend({
  access: z.strictObject({
    level: dataLevelSchema,
    /** Whether row policies limit the rows they see. */
    rowsLimited: z.boolean(),
  }),
});
export type TableMetadata = z.infer<typeof tableMetadataSchema>;

/**
 * What `@novi/query` needs of a table, from the metadata API's form: its
 * active fields in their order, with foreign keys as references.
 */
export function toRelationInfo(table: TableWithFields): RelationInfo {
  return {
    schema: table.schema,
    name: table.name,
    displayName: table.displayName,
    columns: table.fields
      .filter((field) => field.active)
      .sort((a, b) => a.position - b.position)
      .map((field) => ({
        name: field.name,
        displayName: field.displayName,
        baseType: field.baseType,
        semanticType: field.semanticType,
        temporalStorage: field.temporalStorage,
        primaryKey: field.primaryKey,
        foreignKey:
          field.foreignKey === null
            ? null
            : {
                schema: field.foreignKey.schema,
                table: field.foreignKey.table,
                column: field.foreignKey.column,
              },
        visibility: field.visibility,
        display: field.display,
        fingerprint: field.fingerprint,
      })),
  };
}

export const metadataRoutes = {
  tables: defineRoute({
    method: "GET",
    path: "/api/v1/datasources/:id/tables",
    params: idParamsSchema,
    response: z.strictObject({ datasourceId: idSchema, tables: z.array(tableMetadataSchema) }),
    summary:
      "The active tables of a data source that the person may see (`view` or more), with their fields.",
  }),
  updateTable: defineRoute({
    method: "PATCH",
    path: "/api/v1/tables/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      displayName: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
      visible: z.boolean().optional(),
    }),
    response: tableMetadataSchema,
    summary: "Changes how a table is presented. A sync never overwrites these edits.",
  }),
  updateField: defineRoute({
    method: "PATCH",
    path: "/api/v1/fields/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      displayName: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
      semanticType: semanticTypeSchema.nullable().optional(),
      visibility: fieldVisibilitySchema.optional(),
      display: fieldDisplaySchema.nullable().optional(),
      temporalStorage: temporalStorageSchema.nullable().optional(),
      /** A key the database does not declare; null removes an administrator's key. */
      foreignKey: fieldRefSchema.nullable().optional(),
    }),
    response: fieldSchema,
    summary: "Changes what Novi says about a field. A sync never overwrites these edits.",
  }),
};
