import { z } from "zod";
import { contentGrantSchema, dataGrantSchema, dataLevelSchema } from "../access.ts";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { groupSummarySchema } from "./auth.ts";
import { partQueryShape, partShape } from "./common.ts";
import { tableSummarySchema } from "./metadata.ts";

/**
 * Grants, for the permissions screens: read and replace each kind, and
 * explain what one person may do with a data source's tables. Administrators
 * pass every check and need no grants.
 *
 * Replacing sends the `revision` the screen read; a replace over a newer one
 * is refused with `conflict`, before anything else is said of it, so two
 * administrators cannot silently undo each other's changes. Deleting a group
 * or a collection raises the revision of the grants that go with it.
 */

/**
 * The groups and collections named by the grants of a replace that are not
 * there: `details.missing` of its refusal (`invalid-request`). A grant that
 * was saved goes with its group or collection and raises the revision, so
 * these are of grants made since the grants were read.
 */
const missingSchema = z.object({ groups: z.array(idSchema), collections: z.array(idSchema) });
export type MissingPlaces = z.infer<typeof missingSchema>;

/** What a refusal's details say is missing; nothing where they say none. */
export function missingFrom(details: Readonly<Record<string, unknown>> | undefined): MissingPlaces {
  const read = missingSchema.safeParse(details?.missing);
  return read.success ? read.data : { groups: [], collections: [] };
}

/** A collection a grant is on, with the collections above it, to name and place it. */
export const grantedCollectionSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  /** From the root down to the collection it is in; empty for the root. */
  path: z.array(z.strictObject({ id: idSchema, name: z.string() })),
});

export const contentPermissionsSchema = z.strictObject({
  revision: z.number().int().min(0),
  groups: z.array(groupSummarySchema),
  grants: z.array(contentGrantSchema),
  /** The root and every collection a grant is on: as many as there are grants, whatever the tree. */
  collections: z.array(grantedCollectionSchema),
});
export type ContentPermissions = z.infer<typeof contentPermissionsSchema>;

const placeSchema = z.number().int().min(0);
/**
 * How one group's members are among other groups', which are places in the
 * list this is in (core's `ListedOverlap`, read with `overlapOf`): what a
 * change to its grants does to its people depends on them.
 */
export const groupOverlapSchema = z.strictObject({
  groupId: idSchema,
  /** Other groups that hold every one of its members. Everyone always does, and is not listed. */
  within: z.array(placeSchema),
  /** Other groups that hold some of its members, not all. */
  sharing: z.array(placeSchema),
});

/** A schema of a data source, and how many of its tables are there. */
export const sourceSchemaSchema = z.strictObject({
  name: z.string(),
  tableCount: z.number().int().min(0),
});
export type SourceSchema = z.infer<typeof sourceSchemaSchema>;

export const dataPermissionsSchema = z.strictObject({
  datasourceId: idSchema,
  revision: z.number().int().min(0),
  groups: z.array(groupSummarySchema),
  grants: z.array(dataGrantSchema),
  /**
   * The tables the grants name that are there, without their fields (read
   * them as any table's): at most one for each grant, whatever the source
   * holds. A grant on a table that is gone names none.
   */
  tables: z.array(tableSummarySchema),
  /** The schemas the grants name, each with how many tables it holds; none for a schema gone. */
  schemas: z.array(sourceSchemaSchema),
  /**
   * How many tables the source holds, and in how many schemas: with the
   * above, what core's `decidingTables` needs to say what a change does.
   */
  tableCount: z.number().int().min(0),
  schemaCount: z.number().int().min(0),
  /**
   * For each group that shares someone with another, the groups that hold
   * all of its members and those that hold some (Administrators, who may do
   * everything, left out): for saying what a change to one group's grants
   * does to its people.
   */
  overlaps: z.array(groupOverlapSchema),
});
export type DataPermissions = z.infer<typeof dataPermissionsSchema>;

/**
 * One person's effective access to one table, and the groups behind each
 * part of it, as `core`'s `explainTableAccess` works it out from the rules
 * the server decides with.
 */
export const effectiveTableAccessSchema = z.strictObject({
  tableId: idSchema,
  schema: z.string().nullable(),
  name: z.string(),
  displayName: z.string(),
  level: dataLevelSchema,
  /** Their groups that each give `level`. Empty when it is `none`. */
  levelBy: z.array(groupSummarySchema),
  /** `limited` when every group that gives the table has a row policy on it. */
  rows: z.enum(["all", "limited", "none"]),
  /**
   * Their groups that decide the rows: for `all`, those that give the table
   * without a row policy (lifting any other group's); for `limited`, those
   * whose policies limit them. Empty for `none`.
   */
  rowsBy: z.array(groupSummarySchema),
  /**
   * Set when the rows are `limited` by a policy that cannot be applied
   * with this person's attributes (one holds several values where the
   * policy can take one, or cannot be read as what it is compared with):
   * what their runs on the table are refused with. Null otherwise.
   */
  problem: z.string().nullable(),
});
export type EffectiveTableAccess = z.infer<typeof effectiveTableAccessSchema>;

export const effectiveAccessSchema = z.strictObject({
  user: z.strictObject({
    id: idSchema,
    name: z.string(),
    email: z.string(),
    isAdmin: z.boolean(),
    /**
     * False once deactivated: they cannot sign in and every request of
     * theirs is refused. What follows is then what their groups give, which
     * they can use only once reactivated.
     */
    active: z.boolean(),
  }),
  groups: z.array(groupSummarySchema),
  /** Access to the whole source, which native queries need. */
  source: z.strictObject({ level: dataLevelSchema, native: z.boolean() }),
  tables: z.array(effectiveTableAccessSchema),
});
export type EffectiveAccess = z.infer<typeof effectiveAccessSchema>;

export const permissionRoutes = {
  content: defineRoute({
    method: "GET",
    path: "/api/v1/permissions/content",
    access: "admin",
    response: contentPermissionsSchema,
    summary: "Every content grant, with the groups they name.",
  }),
  replaceContent: defineRoute({
    method: "PUT",
    path: "/api/v1/permissions/content",
    access: "admin",
    body: z.strictObject({
      revision: z.number().int().min(0),
      grants: z.array(contentGrantSchema).max(10_000),
    }),
    response: contentPermissionsSchema,
    summary:
      "Replaces every content grant. Personal collections take none; Administrators need none.",
  }),
  data: defineRoute({
    method: "GET",
    path: "/api/v1/permissions/data/:id",
    access: "admin",
    params: z.strictObject({ id: idSchema }),
    response: dataPermissionsSchema,
    summary: "The data grants on one data source, and which row policies other grants lift.",
  }),
  dataSchemas: defineRoute({
    method: "GET",
    path: "/api/v1/permissions/data/:id/schemas",
    access: "admin",
    params: z.strictObject({ id: idSchema }),
    query: z.strictObject({
      /** Words to find in a schema's name, ignoring case. */
      q: z.string().trim().min(1).max(200).optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({ schemas: z.array(sourceSchemaSchema), ...partShape }),
    summary:
      "The schemas of a data source's tables that are there, by name, a part at a time, each with how many tables it holds.",
  }),
  replaceData: defineRoute({
    method: "PUT",
    path: "/api/v1/permissions/data/:id",
    access: "admin",
    params: z.strictObject({ id: idSchema }),
    body: z.strictObject({
      revision: z.number().int().min(0),
      grants: z.array(dataGrantSchema).max(10_000),
    }),
    response: dataPermissionsSchema,
    summary:
      "Replaces the data grants on one data source. A row policy must be a condition over its table's columns.",
  }),
  explain: defineRoute({
    method: "GET",
    path: "/api/v1/permissions/data/:id/people/:userId",
    access: "admin",
    params: z.strictObject({ id: idSchema, userId: idSchema }),
    response: effectiveAccessSchema,
    summary:
      "What one person may do with each table of a data source, and which of their groups make it so.",
  }),
};
