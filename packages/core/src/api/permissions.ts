import { z } from "zod";
import { contentGrantSchema, dataGrantSchema, dataLevelSchema } from "../access.ts";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { groupSummarySchema } from "./auth.ts";

/**
 * Grants, for the permissions screens: read and replace each kind, and
 * explain what one person may do with a data source's tables. Administrators
 * pass every check and need no grants.
 *
 * Replacing sends the `revision` the screen read; a replace over a newer one
 * is refused with `conflict`, so two administrators cannot silently undo each
 * other's changes.
 */

export const contentPermissionsSchema = z.strictObject({
  revision: z.number().int().min(0),
  groups: z.array(groupSummarySchema),
  grants: z.array(contentGrantSchema),
});
export type ContentPermissions = z.infer<typeof contentPermissionsSchema>;

/** A row policy that changes nothing for some people, and why. */
export const liftedPolicySchema = z.strictObject({
  groupId: idSchema,
  tableId: idSchema,
  /** Groups that give the same table without a policy; their members see every row. */
  liftedBy: z.array(groupSummarySchema),
});
export type LiftedPolicy = z.infer<typeof liftedPolicySchema>;

export const dataPermissionsSchema = z.strictObject({
  datasourceId: idSchema,
  revision: z.number().int().min(0),
  groups: z.array(groupSummarySchema),
  grants: z.array(dataGrantSchema),
  /** Row policies that other groups' grants lift, to show beside each policy. */
  liftedPolicies: z.array(liftedPolicySchema),
});
export type DataPermissions = z.infer<typeof dataPermissionsSchema>;

/** One person's effective access to one table, and where it comes from. */
export const effectiveTableAccessSchema = z.strictObject({
  tableId: idSchema,
  schema: z.string().nullable(),
  name: z.string(),
  displayName: z.string(),
  level: dataLevelSchema,
  /** `limited` when every group that gives the table has a row policy on it. */
  rows: z.enum(["all", "limited", "none"]),
  /** Their groups whose row policies limit the rows (when `rows` is `limited`). */
  limitedBy: z.array(groupSummarySchema),
  /** Their groups that give the table without a policy (so lift any policy). */
  unrestrictedBy: z.array(groupSummarySchema),
});
export type EffectiveTableAccess = z.infer<typeof effectiveTableAccessSchema>;

export const effectiveAccessSchema = z.strictObject({
  user: z.strictObject({
    id: idSchema,
    name: z.string(),
    email: z.string(),
    isAdmin: z.boolean(),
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
