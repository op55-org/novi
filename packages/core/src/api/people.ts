import { z } from "zod";
import { contentLevelSchema } from "../access.ts";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import {
  descriptionSchema,
  emailSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
  partQueryShape,
  partShape,
  userAttributesSchema,
} from "./common.ts";
import { confirmedDeletionSchema, countedThingsSchema, deletionAccountSchema } from "./deletion.ts";

/**
 * People and groups, for administrators. People are invited with a one-time
 * link (no email server is needed: the administrator passes the link on),
 * deactivated, and given attributes that row policies read. Someone
 * deactivated can be removed for good, with everything that identifies
 * them. Every person is in Everyone, which has no member list of its own.
 */

/** A one-time link an administrator passes on: an invitation or a password reset. */
export const oneTimeLinkSchema = z.strictObject({
  url: z.string(),
  expiresAt: instantSchema,
});
export type OneTimeLink = z.infer<typeof oneTimeLinkSchema>;

/**
 * Where a membership comes from. A person can be in a group for several
 * reasons at once (an administrator added them, and a sign-in provider's
 * claims say so); they are in it while any one of them holds, and each is
 * kept and removed on its own.
 */
export const membershipOriginSchema = z.discriminatedUnion("kind", [
  /** An administrator added them. */
  z.strictObject({ kind: z.literal("manual") }),
  /** A sign-in provider's claims did; replaced at each sign-in through it. */
  z.strictObject({ kind: z.literal("provider"), providerId: idSchema, providerName: z.string() }),
]);
export type MembershipOrigin = z.infer<typeof membershipOriginSchema>;

/** A person as the People screen shows them. */
export const userDetailSchema = z.strictObject({
  id: idSchema,
  email: z.string(),
  /**
   * False when a sign-in provider gave the address without its being
   * verified: it is a label, not the account's, and gives way to an
   * invitation or a verified sign-in for the same address. Setting the
   * address here verifies it.
   */
  emailVerified: z.boolean(),
  name: z.string(),
  /** False once deactivated: they cannot sign in and their sessions have ended. */
  active: z.boolean(),
  /** False until they accept their invitation, or when they sign in only through a provider. */
  hasPassword: z.boolean(),
  isAdmin: z.boolean(),
  attributes: userAttributesSchema,
  /**
   * Raised by every change to what an administrator edits here: name,
   * email, attributes, groups, and whether they are active. An update names
   * the revision it read.
   */
  revision: z.number().int().min(1),
  /** Their groups other than Everyone, each with where their membership comes from. */
  groups: z.array(
    z.strictObject({
      id: idSchema,
      name: z.string(),
      origins: z.array(membershipOriginSchema).min(1),
    }),
  ),
  personalCollectionId: idSchema,
  createdAt: instantSchema,
  lastSignInAt: instantSchema.nullable(),
  /**
   * False when deactivating them would leave no active administrator who
   * can sign in: they are the last one.
   */
  canDeactivate: z.boolean(),
  /** The providers they sign in through, each with when they last did. */
  identities: z.array(
    z.strictObject({
      providerId: idSchema,
      providerName: z.string(),
      lastSignInAt: instantSchema.nullable(),
    }),
  ),
  /**
   * Attributes a sign-in provider gives them, by name: replaced at each
   * sign-in through it, and not changed by hand.
   */
  providedAttributes: z.record(
    z.string(),
    z.strictObject({ providerId: idSchema, providerName: z.string() }),
  ),
});
export type UserDetail = z.infer<typeof userDetailSchema>;

export const GROUP_KINDS = ["everyone", "administrators", "custom"] as const;

export const groupDetailSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  /** Everyone and Administrators are built in: they cannot be deleted or renamed. */
  kind: z.enum(GROUP_KINDS),
  /** Active members; for Everyone, every active person. */
  memberCount: z.number().int(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
  /** Whether members can be added and removed (not for Everyone). */
  canManageMembers: z.boolean(),
  /** Raised by every change of its name or description. A change names the revision it read. */
  revision: z.number().int().min(1),
});
export type GroupDetail = z.infer<typeof groupDetailSchema>;

export const groupMemberSchema = z.strictObject({
  user: z.strictObject({
    id: idSchema,
    name: z.string(),
    email: z.string(),
    /** False for an address a provider gave unverified (`UserDetail.emailVerified`). */
    emailVerified: z.boolean(),
    active: z.boolean(),
  }),
  /** Where their membership comes from: one or more origins. */
  origins: z.array(membershipOriginSchema).min(1),
  /** Who added them, when an administrator did. */
  addedBy: z.strictObject({ id: idSchema, name: z.string() }).nullable(),
  /** When their earliest membership began. */
  addedAt: instantSchema,
  /**
   * Whether an administrator can remove them: false when no administrator
   * added them (a provider's claims did: change those instead), and when
   * removing them would leave no active administrator who can sign in.
   */
  canRemove: z.boolean(),
});
export type GroupMember = z.infer<typeof groupMemberSchema>;

/**
 * What an invitation gives on the shared root collection: the level a
 * person invited has there in Everyone and the groups chosen for them,
 * with the collection's name. A new installation lets everyone edit it;
 * `none` where an administrator has taken that away and no chosen group
 * gives it back.
 */
export const invitationAccessSchema = z.strictObject({
  collection: z.strictObject({ id: idSchema, name: z.string() }),
  level: contentLevelSchema,
});
export type InvitationAccess = z.infer<typeof invitationAccessSchema>;

/**
 * The groups an invitation is for, besides Everyone, as the form has them
 * chosen: the query string repeats `groupIds` for each, or gives it once.
 */
export const invitationAccessQuerySchema = z.strictObject({
  groupIds: z
    .union([idSchema, z.array(idSchema).max(100)])
    .optional()
    .transform((ids) => (ids === undefined ? [] : typeof ids === "string" ? [ids] : ids)),
});

/**
 * What removing a deactivated person for good ends, and what is in their
 * personal collection: how much of it there is, and what deleting it with
 * them would take or be held by.
 */
export const removalPreviewSchema = z.strictObject({
  revision: z.number().int().min(1),
  seal: z.string(),
  /**
   * What goes if their personal collection's contents are deleted with
   * them: `inside` counts what it holds. Moved, none of it does.
   */
  items: deletionAccountSchema,
  /**
   * Other people's agents' tokens limited to their personal collection and
   * nothing else. They end with it, whether what it held is moved, deleted,
   * or was nothing; `items.tokens` does not count them.
   */
  tokens: z.number().int().min(0),
  /** Subscriptions they made, by the name of what each sends; they end. */
  subscriptions: countedThingsSchema,
  /** Public links published as them, by label and reference; they stop. */
  publicLinks: countedThingsSchema,
});
export type RemovalPreview = z.infer<typeof removalPreviewSchema>;

/** What becomes of a removed person's own items: moved into a collection, or deleted for good. */
export const removedItemsSchema = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("move"), collectionId: idSchema }),
  z.strictObject({ do: z.literal("delete") }),
]);
export type RemovedItems = z.infer<typeof removedItemsSchema>;

const memberParams = z.strictObject({ id: idSchema, userId: idSchema });
const identityParams = z.strictObject({ id: idSchema, providerId: idSchema });

export const userRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/users",
    access: "admin",
    query: z.strictObject({
      /** Words to find in a person's name or email, or a group they are in, ignoring case. */
      q: z.string().trim().min(1).max(200).optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({
      users: z.array(userDetailSchema),
      ...partShape,
      /** How many people match, in every part. */
      total: z.number().int().min(0),
    }),
    summary:
      "People, active or not, by name, a part at a time; with `q`, those whose name, email, or group holds it.",
  }),
  attributes: defineRoute({
    method: "GET",
    path: "/api/v1/user-attributes",
    access: "admin",
    response: z.strictObject({ names: z.array(z.string()) }),
    summary: "The names of the attributes people have, in order, for writing row policies.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/users/:id",
    access: "admin",
    params: idParamsSchema,
    response: userDetailSchema,
    summary: "One person.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/users",
    access: "admin",
    body: z.strictObject({
      email: emailSchema,
      name: entityNameSchema,
      /** Groups to add them to, besides Everyone. */
      groupIds: z.array(idSchema).max(100).optional(),
      attributes: userAttributesSchema.optional(),
    }),
    /** No invitation while single sign-on is required: their first sign-in through a provider that joins their address is their account. */
    response: z.strictObject({ user: userDetailSchema, invitation: oneTimeLinkSchema.nullable() }),
    summary:
      "Adds a person and makes their invitation link, which the administrator passes on. It works once, for 7 days. While single sign-on is required, it makes none.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/users/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      /** The revision read; refused with `conflict` when someone changed the person since. */
      revision: z.number().int().min(1),
      email: emailSchema.optional(),
      name: entityNameSchema.optional(),
      /**
       * Replaces their attributes whole. Those a sign-in provider gives
       * (`providedAttributes`) must be sent as they are.
       */
      attributes: userAttributesSchema.optional(),
      /** False deactivates them and ends their sessions; true reactivates them. */
      active: z.boolean().optional(),
      /**
       * The groups an administrator puts them in, Administrators among them,
       * besides Everyone. Replaces the memberships an administrator gave;
       * those a sign-in provider gives stay.
       */
      groupIds: z.array(idSchema).max(100).optional(),
    }),
    response: userDetailSchema,
    summary:
      "Changes what is given of a person (email, name, attributes, groups an administrator chose, whether they are active) at once, leaving the rest. Refused with `conflict` when someone changed them since `revision`. The last administrator cannot be deactivated or leave Administrators.",
  }),
  invitationAccess: defineRoute({
    method: "GET",
    path: "/api/v1/invitations/access",
    access: "admin",
    query: invitationAccessQuerySchema,
    response: invitationAccessSchema,
    summary:
      "What a person invited into the chosen groups (`groupIds`, repeated) may do in the shared root collection: their level there in Everyone and those groups, as their own access will decide it. Refused with `invalid-request` when a chosen group does not exist.",
  }),
  invite: defineRoute({
    method: "POST",
    path: "/api/v1/users/:id/invitation",
    access: "admin",
    params: idParamsSchema,
    response: oneTimeLinkSchema,
    summary: "Makes a new invitation link for someone who has not set a password yet.",
  }),
  passwordReset: defineRoute({
    method: "POST",
    path: "/api/v1/users/:id/password-reset",
    access: "admin",
    params: idParamsSchema,
    response: oneTimeLinkSchema,
    summary:
      "Makes a one-time link that lets a person choose a new password. It works for 24 hours.",
  }),
  signOutEverywhere: defineRoute({
    method: "POST",
    path: "/api/v1/users/:id/sign-out-everywhere",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary: "Ends every session a person has.",
  }),
  removePreview: defineRoute({
    method: "GET",
    path: "/api/v1/users/:id/remove-preview",
    access: "admin",
    params: idParamsSchema,
    response: removalPreviewSchema,
    summary:
      "What removing a deactivated person for good would end, and how much is in their personal collection.",
  }),
  remove: defineRoute({
    method: "POST",
    path: "/api/v1/users/:id/remove",
    access: "admin",
    params: idParamsSchema,
    body: confirmedDeletionSchema.extend({ items: removedItemsSchema }),
    response: okSchema,
    summary:
      "Removes a deactivated person for good: their name, address, attributes, identities, sessions, and tokens are erased, their subscriptions and public links end, and Activity keeps its events without them. What they made in shared collections stays; their own items are moved to `items.collectionId` or deleted. All of it or none. Refused with `conflict` while they are active, and when they or what goes with them changed since `remove-preview`; nobody removes themselves.",
  }),
  disconnect: defineRoute({
    method: "DELETE",
    path: "/api/v1/users/:id/identities/:providerId",
    access: "admin",
    params: identityParams,
    response: userDetailSchema,
    summary:
      "Disconnects a person from a sign-in provider: their identity there, the groups and attributes it gave them, and the sessions begun through it end. Their next sign-in through it is decided as a first one. Refused when no administrator who can sign in would be left.",
  }),
};

export const groupRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/groups",
    access: "admin",
    response: z.strictObject({ groups: z.array(groupDetailSchema) }),
    summary: "Every group, the built-in ones first.",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/groups",
    access: "admin",
    body: z.strictObject({
      name: entityNameSchema,
      description: descriptionSchema.optional(),
    }),
    response: groupDetailSchema,
    summary: "Makes a group. Group names are unique, ignoring case.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/groups/:id",
    access: "admin",
    params: idParamsSchema,
    body: z.strictObject({
      /** The revision read; refused with `conflict` when someone changed the group since. */
      revision: z.number().int().min(1),
      name: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
    }),
    response: groupDetailSchema,
    summary:
      "Renames a group or changes its description. Refused with `conflict` when someone changed it since `revision`. Built-in groups keep their names.",
  }),
  delete: defineRoute({
    method: "DELETE",
    path: "/api/v1/groups/:id",
    access: "admin",
    params: idParamsSchema,
    response: okSchema,
    summary: "Deletes a group with its memberships and grants. Built-in groups cannot be deleted.",
  }),
  members: defineRoute({
    method: "GET",
    path: "/api/v1/groups/:id/members",
    access: "admin",
    params: idParamsSchema,
    response: z.strictObject({ members: z.array(groupMemberSchema) }),
    summary: "A group's members. Everyone lists none: it holds every person.",
  }),
  addMember: defineRoute({
    method: "PUT",
    path: "/api/v1/groups/:id/members/:userId",
    access: "admin",
    params: memberParams,
    response: okSchema,
    summary:
      "Adds a person to a group as an administrator's choice. Adding someone an administrator already added changes nothing.",
  }),
  removeMember: defineRoute({
    method: "DELETE",
    path: "/api/v1/groups/:id/members/:userId",
    access: "admin",
    params: memberParams,
    response: okSchema,
    summary:
      "Removes the membership an administrator gave; one a sign-in provider gives stays. The last administrator who can sign in cannot leave Administrators.",
  }),
};
