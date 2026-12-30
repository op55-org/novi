import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { jsonSchema } from "../types.ts";
import { instantSchema, partQueryShape, partShape } from "./common.ts";

/**
 * What was done in Novi, as administrators read it: the audit events the
 * server writes with every change, newest first.
 */

/**
 * Every kind of audit event the server writes, as `<entity>.<verb>`. The
 * server's audit log takes no other, and the Activity page has a sentence
 * for each.
 */
export const AUDIT_ACTIONS = [
  "agent.call",
  "agent-app.create",
  "agent-app.delete",
  "agents.settings",
  "collection.create",
  "collection.delete",
  "collection.move",
  "collection.restore",
  "collection.trash",
  "collection.update",
  "dashboard.create",
  "dashboard.delete",
  "dashboard.move",
  "dashboard.restore",
  "dashboard.trash",
  "dashboard.update",
  "datasource.copy.start-over",
  "datasource.create",
  "datasource.delete",
  "datasource.sync",
  "datasource.sync.stop",
  "datasource.update",
  "field.update",
  "group.add-member",
  "group.create",
  "group.delete",
  "group.remove-member",
  "group.update",
  "identity.disconnect",
  "identity.join",
  "instance.setup",
  "permissions.replace-content",
  "permissions.replace-data",
  "public-link.create",
  "public-link.copy",
  "public-link.publish",
  "public-link.take-over",
  "public-link.stop",
  "public-link.settings",
  "channel.update",
  "subscription.create",
  "subscription.update",
  "subscription.pause",
  "subscription.stop",
  "subscription.send",
  "subscription.leave",
  "question.create",
  "question.delete",
  "question.move",
  "question.restore",
  "question.trash",
  "question.update",
  "session.oldest-ended",
  "session.sign-in",
  "session.sign-out",
  "settings.update",
  "sign-in-provider.create",
  "sign-in-provider.delete",
  "sign-in-provider.disable",
  "sign-in-provider.enable",
  "sign-in-provider.try",
  "sign-in-provider.update",
  "sign-in.require",
  "sign-in.stop-requiring",
  "table.update",
  "token.create",
  "token.revoke",
  "user.accept-invitation",
  "user.admit",
  "user.change-password",
  "user.deactivate",
  "user.invite",
  "user.password-reset-link",
  "user.provider-attributes",
  "user.provider-groups",
  "user.reactivate",
  "user.recover",
  "user.recovery-link",
  "user.remove",
  "user.reset-password",
  "user.sign-in-limited",
  "user.sign-out-everywhere",
  "user.update",
  "user.verify-email",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Someone or something an event names: its id, and its name now (null once it is gone). */
const namedSchema = z.strictObject({ id: z.string(), name: z.string().nullable() });

/** One audit event, with the names of what it names, read when it is listed. */
export const activityEventSchema = z.strictObject({
  id: idSchema,
  at: instantSchema,
  /** Its kind: one of `AUDIT_ACTIONS`, or one an older or newer server wrote. */
  action: z.string(),
  /** The person who did it; null for Novi itself. */
  actor: namedSchema.nullable(),
  /** The kind of thing it was done to (`user`, `question`, ...), and that thing, where it has one. */
  entityType: z.string(),
  entity: namedSchema.nullable(),
  /** The person it was about besides, where it names one (a membership's, a token's owner). */
  person: namedSchema.nullable(),
  /** The sign-in provider it names, where it names one. */
  provider: namedSchema.nullable(),
  /**
   * The agent that did it for its person, where one did: the client as it
   * names itself, the tool's name, and the tool's title as its file
   * declares it (null for a tool no longer registered).
   */
  agent: z
    .strictObject({
      client: z.string().nullable(),
      tool: z.string().nullable(),
      toolTitle: z.string().nullable(),
    })
    .nullable(),
  /** What it recorded, as it was written: counts, names, what changed. Never a secret. */
  details: z.record(z.string(), jsonSchema),
});
export type ActivityEvent = z.infer<typeof activityEventSchema>;

export const activityRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/activity",
    access: "admin",
    query: z.strictObject({
      /** Only events by this person, or about them. */
      person: idSchema.optional(),
      /** Only events of this kind. */
      kind: z.enum(AUDIT_ACTIONS).optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({ events: z.array(activityEventSchema), ...partShape }),
    summary:
      "What was done in Novi, newest first, a part at a time; only an administrator's, or a kind's, when asked.",
  }),
};
