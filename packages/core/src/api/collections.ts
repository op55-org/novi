import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import {
  descriptionSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
  partQueryShape,
  partShape,
} from "./common.ts";
import { confirmedDeletionSchema, deletionPreviewSchema } from "./deletion.ts";

/**
 * Collections: folders of questions and dashboards, nested under one root.
 * Each person also has a personal collection, which is theirs and
 * administrators' only. Deleting moves to the trash; the trash can restore,
 * or delete for good (`deletion.ts`).
 */

/**
 * The root collection's id. Every collection that is not personal descends
 * from it, and a content grant on it applies to everything that has no grant
 * nearer.
 */
export const ROOT_COLLECTION_ID = "00000000-0000-7000-8000-000000000010";

/**
 * What a person may do to a collection, a dashboard, or a question, decided
 * by the server as the routes that do each decide it. Screens offer exactly
 * these.
 */
export const contentActionsSchema = z.strictObject({
  /** Change its name or description: a collection's or question's update, a dashboard's save. */
  rename: z.boolean(),
  /**
   * Change what it holds: put new things in a collection; save a question's
   * chart (its query also needs `canEditQuery`); save a dashboard's cards,
   * tabs, and filters.
   */
  edit: z.boolean(),
  /** Move it to another collection (which needs `edit` there too). */
  move: z.boolean(),
  trash: z.boolean(),
  /** Take it out of the trash: it was put there itself, and what holds it is not in the trash. */
  restore: z.boolean(),
  /** Delete it for good: it was put in the trash itself. */
  delete: z.boolean(),
});
export type ContentActions = z.infer<typeof contentActionsSchema>;

/** The revision a change from a list or a page was read at; a change since is refused with `conflict`. */
const revisionBody = { revision: z.number().int().min(1) };

/** One step of a collection's path, for breadcrumbs. */
export const collectionCrumbSchema = z.strictObject({
  id: idSchema,
  /** Null for a collection the person may not see: a restricted collection, shown without its name. */
  name: z.string().nullable(),
});
export type CollectionCrumb = z.infer<typeof collectionCrumbSchema>;

/** How many groups an audience names; the rest are counted. */
export const AUDIENCE_NAMES = 3;

/**
 * Who can open what is in a collection, as the server decides it from the
 * grants: its owner (a personal collection), everyone, or the people
 * in some groups. Administrators can open everything and are not named.
 */
export const collectionAudienceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("personal") }),
  z.strictObject({ kind: z.literal("everyone") }),
  z.strictObject({
    kind: z.literal("groups"),
    /**
     * The first groups by name, at most `AUDIENCE_NAMES`. Empty when no
     * group can: then administrators alone can.
     */
    groups: z.array(z.strictObject({ id: idSchema, name: z.string() })).max(AUDIENCE_NAMES),
    /** How many more groups can. */
    more: z.number().int().min(0),
  }),
]);
export type CollectionAudience = z.infer<typeof collectionAudienceSchema>;

/**
 * Of the people who can open a thing in a collection, which groups can
 * also see the data it reads (its tables, or its data source for SQL; a
 * dashboard's, over its cards), said only of data the person asking may
 * see; where everyone who can open it can see it all, there is none
 * (`MovePreview.data` is null). A row policy that narrows what a group
 * sees is not counted here: they see an answer. A group is named only
 * where the person may otherwise know it by name (their own groups, and
 * those named as who can open the collection; any, for an administrator);
 * `others` says that more groups can.
 */
export const dataAudienceSchema = z.strictObject({
  /** The first such groups by name, at most `AUDIENCE_NAMES`. */
  groups: z.array(z.strictObject({ id: idSchema, name: z.string() })).max(AUDIENCE_NAMES),
  /** Whether more groups than those named can see it. */
  others: z.boolean(),
  /**
   * How many of its questions some who can open it cannot see the data of:
   * of a dashboard's cards, those whose data the person asking may see; 1
   * for a question.
   */
  questions: z.number().int().min(1),
});
export type DataAudience = z.infer<typeof dataAudienceSchema>;

/**
 * The server's account of a move, which a page asks for before moving: a
 * collection, a dashboard, or a question, to one collection. Whether the
 * person may make it is decided by the same function the move is, and
 * says why not.
 */
export const movePreviewSchema = z.strictObject({
  allowed: z.boolean(),
  /** Why not, in the words the move would be refused with; null when allowed. */
  refusal: z.string().nullable(),
  destination: z.strictObject({
    id: idSchema,
    /** Whether it is in the person's own items (their personal collection). */
    theirOwn: z.boolean(),
    /** Who can open it; null when the person may not see it. */
    audience: collectionAudienceSchema.nullable(),
  }),
  /**
   * For a question or a dashboard: of those who can open the destination,
   * who can see its data there (`dataAudienceSchema`); null when all of
   * them can, for a collection, where the person may not see the
   * destination, or where they may not see its data themselves (a
   * dashboard's cards whose data they may not see are left out).
   */
  data: dataAudienceSchema.nullable(),
  /**
   * Whose own items the thing is in, where they are someone else's than
   * the person's, and whether that person can open the destination: one
   * who cannot loses it by the move. Null for a thing in a shared
   * collection, or in the person's own items.
   */
  owner: z.strictObject({ id: idSchema, name: z.string(), canOpen: z.boolean() }).nullable(),
  /**
   * For a dashboard: the questions its cards show that are in someone's
   * own items and that the person may see, which may move with it to the
   * destination. Questions in a shared collection are not here: they stay
   * where they are. Empty for a collection or a question.
   */
  questions: z.array(
    z.strictObject({
      id: idSchema,
      name: z.string(),
      revision: z.number().int().min(1),
      /** Whose items it is in. */
      owner: z.strictObject({ id: idSchema, name: z.string() }),
      /** Whether it is offered checked: only the person's own are. */
      offered: z.boolean(),
      /** Whether its owner can open the destination, so still open it there. */
      ownerCanOpen: z.boolean(),
      /** Whether the person may move it there, as the move would decide. */
      allowed: z.boolean(),
    }),
  ),
});
export type MovePreview = z.infer<typeof movePreviewSchema>;

/** What a move's account is asked for: the collection it would go to. */
export const movePreviewQuerySchema = z.strictObject({ to: idSchema });

export const collectionSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  /** Null for the root and for personal collections. */
  parentId: idSchema.nullable(),
  /** Whose personal collection this is (or is inside); null for shared collections. */
  personalOwnerId: idSchema.nullable(),
  /** From the top (the root, or a personal collection) to the parent; empty at the top. */
  path: z.array(collectionCrumbSchema),
  /** Whether it, or a collection it is in, is in the trash. */
  archived: z.boolean(),
  /** Raised by every change to it; a change sends the one it read. */
  revision: z.number().int().min(1),
  /** What the person may do to it; `edit` is putting new things in it. */
  actions: contentActionsSchema,
  /** Who can open what is in it. */
  audience: collectionAudienceSchema,
});
export type Collection = z.infer<typeof collectionSchema>;

/** A collection as the sidebar tree and the collection picker list it, a level at a time. */
export const collectionNodeSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  parentId: idSchema.nullable(),
  personalOwnerId: idSchema.nullable(),
  canEdit: z.boolean(),
  /** Whether it holds a collection the person may see that is not in the trash. */
  hasChildren: z.boolean(),
  /** Who can open what is in it. */
  audience: collectionAudienceSchema,
});
export type CollectionNode = z.infer<typeof collectionNodeSchema>;

/** A collection a search found: as the tree lists it, with where it is. */
export const collectionMatchSchema = z.strictObject({
  ...collectionNodeSchema.shape,
  /** From the top of its tree (the root, or a personal collection) to the one it is in. */
  path: z.array(collectionCrumbSchema),
});
export type CollectionMatch = z.infer<typeof collectionMatchSchema>;

/**
 * Where a thing is, by name, so that a list of things from many places can
 * tell equal names apart: the collection it is in, or the dashboard a
 * question belongs to. A page says a person's own collection as "My items"
 * by its id (`Me.user.personalCollectionId`).
 */
export const placeSchema = z.strictObject({
  type: z.enum(["collection", "dashboard"]),
  id: idSchema,
  /** Null for a collection the person may not see: the one above a collection that they may. */
  name: z.string().nullable(),
});
export type Place = z.infer<typeof placeSchema>;

/**
 * Something in a collection, in the trash, in search results, or among
 * recent items, with where it is and what the person may do to it.
 */
export const itemSchema = z.strictObject({
  type: z.enum(["collection", "question", "dashboard"]),
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  /** The collection it is in; null for the root and for personal collections. */
  collectionId: idSchema.nullable(),
  /** The dashboard a question belongs to, when it belongs to one. */
  dashboardId: idSchema.nullable(),
  /** The collection or dashboard above, by name; null for the root and for personal collections. */
  place: placeSchema.nullable(),
  /** For a question: its chart type (`auto` until someone picks one). */
  display: z.string().nullable(),
  archived: z.boolean(),
  updatedAt: instantSchema,
  /** Raised by every change to it; a change made from a list sends the one listed. */
  revision: z.number().int().min(1),
  actions: contentActionsSchema,
});
export type Item = z.infer<typeof itemSchema>;

/** Something that was put in the trash itself, with when it was. */
export const trashedItemSchema = itemSchema.extend({
  /** When it was put in the trash: a later change to it leaves this as it is. */
  archivedAt: instantSchema,
});
export type TrashedItem = z.infer<typeof trashedItemSchema>;

/**
 * The orders a collection's items come in, rising or falling: by name
 * (collections first, either way), by kind (collections, dashboards,
 * questions, each kind by name), or by when each last changed. The order is
 * part of a part's cursor: a cursor goes on only in the order it was given.
 */
export const collectionOrderShape = {
  sort: z.enum(["name", "type", "updated"]).optional(),
  direction: z.enum(["asc", "desc"]).optional(),
};
export type CollectionSort = NonNullable<z.infer<typeof collectionOrderShape.sort>>;
export type CollectionSortDirection = NonNullable<z.infer<typeof collectionOrderShape.direction>>;

export const collectionRoutes = {
  tree: defineRoute({
    method: "GET",
    path: "/api/v1/collections",
    response: z.strictObject({
      collections: z.array(collectionNodeSchema),
      /**
       * Whether the person may put things in some collection that is not
       * personal and not in the trash: somewhere others can open them.
       */
      canAddShared: z.boolean(),
    }),
    summary:
      "The tops of the collection tree as the person may see it, not in the trash: the root, each collection whose parent they may not see (by name), and their own personal collection. What each holds comes from `children`. Says too whether they may add to any collection that is not personal.",
  }),
  children: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id/children",
    params: idParamsSchema,
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ collections: z.array(collectionNodeSchema), ...partShape }),
    summary:
      "The collections in one that the person may see, not in the trash, by name, a part at a time.",
  }),
  node: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id/node",
    params: idParamsSchema,
    response: collectionNodeSchema,
    summary:
      "One collection as the tree lists it, for a tree that shows it before the part of its level it comes in is read.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id",
    params: idParamsSchema,
    response: collectionSchema,
    summary: "One collection; the root is `ROOT_COLLECTION_ID`.",
  }),
  items: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id/items",
    params: idParamsSchema,
    query: z.strictObject({ ...partQueryShape, ...collectionOrderShape }),
    response: z.strictObject({ items: z.array(itemSchema), ...partShape }),
    summary:
      "What a collection holds and the person may see, a part at a time, in the order asked (by name, collections first, unless another is asked).",
  }),
  create: defineRoute({
    method: "POST",
    path: "/api/v1/collections",
    body: z.strictObject({
      name: entityNameSchema,
      description: descriptionSchema.optional(),
      parentId: idSchema,
    }),
    response: collectionSchema,
    summary: "Makes a collection inside one the person may edit.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/collections/:id",
    params: idParamsSchema,
    body: z.strictObject({
      /** The revision the client read; a change since is refused with `conflict`. */
      revision: z.number().int().min(1),
      name: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
    }),
    response: collectionSchema,
    summary:
      "Renames a collection or changes its description, writing only what is sent. Refused with `conflict` when it changed since `revision`.",
  }),
  movePreview: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id/move-preview",
    params: idParamsSchema,
    query: movePreviewQuerySchema,
    response: movePreviewSchema,
    summary:
      "What moving a collection to `to` would do: whether the person may, decided as the move is, and who can open it there.",
  }),
  move: defineRoute({
    method: "POST",
    path: "/api/v1/collections/:id/move",
    params: idParamsSchema,
    body: z.strictObject({ ...revisionBody, parentId: idSchema }),
    response: collectionSchema,
    summary:
      "Moves a collection into another. Needs `edit` where it is and where it goes; never into itself.",
  }),
  trash: defineRoute({
    method: "POST",
    path: "/api/v1/collections/:id/trash",
    params: idParamsSchema,
    body: z.strictObject(revisionBody),
    response: collectionSchema,
    summary: "Moves a collection, and so everything in it, to the trash.",
  }),
  restore: defineRoute({
    method: "POST",
    path: "/api/v1/collections/:id/restore",
    params: idParamsSchema,
    body: z.strictObject(revisionBody),
    response: collectionSchema,
    summary:
      "Takes a collection out of the trash. Refused while the collection it is in is in the trash.",
  }),
  deletePreview: defineRoute({
    method: "GET",
    path: "/api/v1/collections/:id/delete-preview",
    params: idParamsSchema,
    response: deletionPreviewSchema,
    summary:
      "What deleting a collection in the trash for good would take with it, everything in it included, and what stands in its way. Answered to who may delete it.",
  }),
  delete: defineRoute({
    method: "POST",
    path: "/api/v1/collections/:id/delete",
    params: idParamsSchema,
    body: confirmedDeletionSchema,
    response: okSchema,
    summary:
      "Deletes a collection in the trash for good, with everything in it, as `delete-preview` said: all of it or none. Refused with `conflict` when it is not in the trash, when it or what goes with it changed since, and while something that stays needs a question in it.",
  }),
};

export const trashRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/trash",
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ items: z.array(trashedItemSchema), ...partShape }),
    summary:
      "What was put in the trash directly (not what is in a trashed collection) that the person may edit, the most recently trashed first, a part at a time; `actions.restore` says which can come back now.",
  }),
};
