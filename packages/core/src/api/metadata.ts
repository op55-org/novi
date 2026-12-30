import { z } from "zod";
import { dataLevelSchema } from "../access.ts";
import { identifierSchema } from "../expr.ts";
import { idSchema } from "../ids.ts";
import {
  fieldEditSchema,
  fieldRefSchema,
  fieldSchema,
  fieldStateSchema,
  fieldVisibilitySchema,
  type RelationInfo,
  type TableWithFields,
  tableEditSchema,
  tableStateSchema,
  tableWithFieldsSchema,
  temporalStorageSchema,
} from "../metadata.ts";
import { defineRoute } from "../route.ts";
import { fieldDisplaySchema, semanticTypeSchema } from "../types.ts";
import { placeSchema } from "./collections.ts";
import {
  descriptionSchema,
  idParamsSchema,
  partQueryShape,
  partShape,
  placeNameSchema,
  searchWordsSchema,
} from "./common.ts";

/**
 * The tables and fields of a data source, limited to those a person's data
 * grants let them see, and the administrators' edits to them. The web app
 * builds its `MetadataProvider` from this with `toRelationInfo`.
 */

/** A table with its fields and what the person may do with it. */
export const tableMetadataSchema = tableWithFieldsSchema.extend({
  /**
   * Whether a new question on it opens on a recent period of its main time
   * column: its rows, by the engine's estimate, reach the instance's setting
   * (`largeTableRows`). True only to someone who may build on the table, of
   * one shown to people that has such a column, and so says no more than
   * the period they then see: someone who is not told the estimate
   * (`rowEstimate` null under a row policy) is told this. False says
   * nothing of its size. Their agents are told the same.
   */
  large: z.boolean(),
  /** Opaque identity of this person's effective access and the fields shown in answers. */
  accessKey: z.string().min(1),
  canManageUpload: z.boolean().optional(),
  /** Unusable references on request, with only a count for inaccessible targets. */
  keyIssues: z
    .strictObject({ fields: z.array(idSchema), hidden: z.number().int().nonnegative() })
    .optional(),
  /**
   * For administrators: the last sync found the table and could not read it,
   * so the rest is as it was before.
   */
  unread: z.boolean().optional(),
  /** Why it could not be, in the engine's words, where `unread` is. */
  unreadReason: z.string().optional(),
  access: z.strictObject({
    level: dataLevelSchema,
    /** Whether row policies limit the rows they see. */
    rowsLimited: z.boolean(),
  }),
});
export type TableMetadata = z.infer<typeof tableMetadataSchema>;

/** A table as a list of tables shows it: without its fields, and what is told of it with them. */
export const tableSummarySchema = tableMetadataSchema.omit({
  fields: true,
  large: true,
  accessKey: true,
  unreadReason: true,
});
export type TableSummary = z.infer<typeof tableSummarySchema>;

/**
 * What `@novi/query` needs of a table, from the metadata API's form: its
 * active fields in their order, with foreign keys as references, and
 * whether the person may build on it, and whether it is large, when the
 * table says so.
 */
export function toRelationInfo(
  table: TableWithFields & {
    access?: Pick<TableMetadata["access"], "level">;
    large?: boolean;
  },
): RelationInfo {
  return {
    schema: table.schema,
    name: table.name,
    displayName: table.displayName,
    ...(table.access ? { buildable: table.access.level === "query" } : {}),
    columns: table.fields
      .filter((field) => field.active)
      .sort((a, b) => a.position - b.position)
      .map((field) => ({
        name: field.name,
        ...(field.storedAs === undefined ? {} : { storedAs: field.storedAs }),
        displayName: field.displayName,
        baseType: field.baseType,
        databaseType: field.databaseType,
        ...(field.exactGrouping ? { exactGrouping: field.exactGrouping } : {}),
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
    sortKey: table.sortKey,
    rowEstimate: table.rowEstimate,
    ...(table.large === undefined ? {} : { large: table.large }),
    mainTime: table.mainTime,
  };
}

/** A table as a question names it: by its schema (null where the engine has none) and name. */
export const tableNameSchema = z.strictObject({
  schema: identifierSchema.nullable(),
  name: identifierSchema,
});
export type TableName = z.infer<typeof tableNameSchema>;

/** How many tables one read of tables with their fields may ask for, by id and by name together. */
export const TABLES_PER_READ = 100;

/**
 * A saved question the builder offers as data beside tables: to start a
 * question on, or to join.
 */
export const sourceQuestionSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  /** The collection it is in. */
  place: placeSchema,
  /** Whether it is written in SQL. */
  native: z.boolean(),
  /**
   * Whether a question built on it can read its columns. A question written
   * in SQL has none known until it is run after its SQL last changed. One
   * that has used up its column names withholds them until it is saved as a
   * new question. A question built on it is refused until then.
   */
  columnsKnown: z.boolean(),
});
export type SourceQuestion = z.infer<typeof sourceQuestionSchema>;

const TABLE_EDIT_COUNT = tableEditSchema.options.length;
const FIELD_EDIT_COUNT = fieldEditSchema.options.length;

export const metadataRoutes = {
  tableList: defineRoute({
    method: "GET",
    path: "/api/v1/datasources/:id/table-list",
    params: idParamsSchema,
    query: z.strictObject({
      /** A SQL name lookup, scoped before taking a part. Both names keep their blanks. */
      schema: identifierSchema.optional(),
      name: identifierSchema.optional(),
      ignoreCase: z.literal("true").optional(),
      /** Words to find in a table's name or display name, ignoring case. */
      q: searchWordsSchema.optional(),
      /**
       * Only the tables a question may be started on or joined: those shown
       * in the data model (not hidden by an administrator) that the person
       * may build a question on (`query`). Without it, every table they may
       * see is listed, hidden ones marked by `visible`.
       */
      buildable: z.literal("true").optional(),
      checkKeys: z.literal("true").optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({ tables: z.array(tableSummarySchema), ...partShape }),
    summary:
      "The active tables of a data source that the person may see, without their fields, by schema and name, a part at a time; with `buildable`, only those shown that they may build on.",
  }),
  questions: defineRoute({
    method: "GET",
    path: "/api/v1/datasources/:id/questions",
    params: idParamsSchema,
    query: z.strictObject({
      /** Words to find in a question's name or description, ignoring case. */
      q: z.string().trim().min(1).max(200).optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({ questions: z.array(sourceQuestionSchema), ...partShape }),
    summary:
      "The saved questions of a data source that the person may build a question on, by name, a part at a time: those they may see that are in a collection and not in the trash, with `query` on everything they read, and SQL on the source for one that reads SQL.",
  }),
  anyToAsk: defineRoute({
    method: "GET",
    path: "/api/v1/question-data",
    response: z.strictObject({
      /**
       * Whether a new question has anything to start from: a table or a
       * saved question that `tableList` (with `buildable`) or `questions`
       * gives them on some data source, or a source of theirs whose first
       * sync has not ended, so that its tables are still to come.
       */
      any: z.boolean(),
    }),
    summary:
      "Whether there is any data the person may build a question on: a table, a saved question, or a data source whose tables are still being read for the first time.",
  }),
  table: defineRoute({
    method: "GET",
    path: "/api/v1/tables/:id",
    params: idParamsSchema,
    response: tableMetadataSchema,
    summary: "One active table the person may see, with its fields.",
  }),
  tableFields: defineRoute({
    method: "POST",
    path: "/api/v1/datasources/:id/tables/fields",
    params: idParamsSchema,
    body: z
      .strictObject({
        tableIds: z.array(idSchema).max(TABLES_PER_READ).optional(),
        /** Tables by schema and name, as questions name them. */
        tables: z.array(tableNameSchema).max(TABLES_PER_READ).optional(),
      })
      .refine(
        (body) => {
          const count = (body.tableIds?.length ?? 0) + (body.tables?.length ?? 0);
          return count >= 1 && count <= TABLES_PER_READ;
        },
        { message: `Ask for between 1 and ${TABLES_PER_READ} tables, by id and by name together.` },
      ),
    response: z.strictObject({ tables: z.array(tableMetadataSchema) }),
    summary:
      "Several tables of a data source with their fields: those asked for, by id or by schema and name, that are active and that the person may see, hidden ones included and marked by `visible`. A table that is not there and one the person may not see are left out alike.",
  }),
  updateTable: defineRoute({
    method: "PATCH",
    path: "/api/v1/tables/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      /** The table as the change was started from; refused with `conflict` when it has changed since. */
      expected: tableStateSchema,
      displayName: placeNameSchema("The table's name").optional(),
      description: descriptionSchema.optional(),
      visible: z.boolean().optional(),
      /** A field of the table that holds dates or times; null says it has no main time column. */
      mainTime: identifierSchema.nullable().optional(),
      /**
       * Properties to put back to what sync found. They are no longer the
       * administrator's, so later syncs set them again. A property cannot be
       * both changed and put back.
       */
      reset: z.array(tableEditSchema).max(TABLE_EDIT_COUNT).optional(),
    }),
    response: tableMetadataSchema,
    summary:
      "Changes how a table is presented, or puts properties back to what sync found. A sync never overwrites these edits.",
  }),
  updateField: defineRoute({
    method: "PATCH",
    path: "/api/v1/fields/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      expected: z.object(fieldStateSchema.shape, {
        error: "Send expected with the field as returned by GET /api/v1/tables/:id.",
      }),
      displayName: placeNameSchema("The field's name").optional(),
      description: descriptionSchema.optional(),
      semanticType: semanticTypeSchema.nullable().optional(),
      visibility: fieldVisibilitySchema.optional(),
      display: fieldDisplaySchema.nullable().optional(),
      temporalStorage: temporalStorageSchema.nullable().optional(),
      /** A key the database does not declare; null removes an administrator's key. */
      foreignKey: fieldRefSchema.nullable().optional(),
      /** Properties to put back to what sync found, as for tables. */
      reset: z.array(fieldEditSchema).max(FIELD_EDIT_COUNT).optional(),
    }),
    response: fieldSchema,
    summary:
      "Send the field from GET /api/v1/tables/:id as expected. Changes the field or restores properties from sync. If the field has changed, a 409 includes its current values in details.current.",
  }),
};
