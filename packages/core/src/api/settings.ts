import { z } from "zod";
import { defineRoute } from "../route.ts";
import { timeZoneSchema, weekStartSchema } from "../types.ts";
import { entityNameSchema } from "./common.ts";

/** Instance settings an administrator may change while the server runs. */

export const instanceSettingsSchema = z.strictObject({
  /** The name in the browser's title and on the sign-in page. */
  siteName: z.string(),
  /** The zone reports are computed in when neither the query nor its data source names one. */
  reportTimeZone: z.string(),
  /** The day weeks start on, 0 for Sunday to 6 for Saturday. */
  weekStart: weekStartSchema,
});
export type InstanceSettings = z.infer<typeof instanceSettingsSchema>;

/** What a new installation starts with. */
export const DEFAULT_INSTANCE_SETTINGS: InstanceSettings = {
  siteName: "Novi",
  reportTimeZone: "UTC",
  weekStart: 1,
};

/**
 * The settings with the revision an update must name. Every update raises
 * it; an update naming an older one is refused with `conflict`, so two
 * administrators cannot silently undo each other's changes.
 */
export const settingsReadSchema = z.strictObject({
  ...instanceSettingsSchema.shape,
  revision: z.number().int().min(0),
});
export type SettingsRead = z.infer<typeof settingsReadSchema>;

export const settingsRoutes = {
  get: defineRoute({
    method: "GET",
    path: "/api/v1/settings",
    response: settingsReadSchema,
    summary: "The instance's settings, with the revision they are at.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/settings",
    access: "admin",
    body: z.strictObject({
      /** The revision read; refused with `conflict` when someone changed the settings since. */
      revision: z.number().int().min(0),
      siteName: entityNameSchema.optional(),
      reportTimeZone: timeZoneSchema.optional(),
      weekStart: weekStartSchema.optional(),
    }),
    response: settingsReadSchema,
    summary:
      "Changes the settings given, leaving the others. Refused with `conflict` when someone changed them since `revision`.",
  }),
};
