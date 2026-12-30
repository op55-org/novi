import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { collectionMatchSchema, itemSchema } from "./collections.ts";
import { instantSchema, partQueryShape, partShape, searchWordsSchema } from "./common.ts";

/** Finding what there is: Home, search over what a person may see, and what they opened recently. */

/** How many dashboards Home lists, and how many things under them. */
export const HOME_DASHBOARDS = 8;
export const HOME_RECENT = 10;

/** Something the person opened at its own page, with when they last did. */
export const openedItemSchema = itemSchema.extend({ openedAt: instantSchema });
export type OpenedItem = z.infer<typeof openedItemSchema>;

/** What Home shows a person, all of it among what they may see and nothing of it in the trash. */
export const homeSchema = z.strictObject({
  /**
   * Dashboards in shared collections: those the person opened, the last
   * opened first, then the rest, the last changed first.
   */
  dashboards: z.array(itemSchema).max(HOME_DASHBOARDS),
  /** Whether there are more of those than `dashboards` lists. */
  moreDashboards: z.boolean(),
  /** Questions and dashboards the person opened, newest first, without those in `dashboards`. */
  opened: z.array(openedItemSchema).max(HOME_RECENT),
  /**
   * Questions in shared collections, the last changed first: what to look
   * at for someone with nothing in `opened`, and empty for anyone else.
   */
  changed: z.array(itemSchema).max(HOME_RECENT),
  /**
   * Whether the person may add a data source and there is nothing yet but
   * the sample data Novi came with: no other data source, no uploaded table.
   */
  connectData: z.boolean(),
});
export type Home = z.infer<typeof homeSchema>;

/** A table a search found: what names it, and the data source it is in. */
export const tableMatchSchema = z.strictObject({
  id: idSchema,
  datasourceId: idSchema,
  datasourceName: z.string(),
  schema: z.string().nullable(),
  name: z.string(),
  displayName: z.string(),
  description: z.string().nullable(),
});
export type TableMatch = z.infer<typeof tableMatchSchema>;

export const searchRoutes = {
  home: defineRoute({
    method: "GET",
    path: "/api/v1/home",
    response: homeSchema,
    summary:
      "What Home shows: the shared dashboards the person may see, those they opened last first; what else they opened, or, for someone with nothing there, the shared questions last changed; and whether to offer connecting data.",
  }),
  search: defineRoute({
    method: "GET",
    path: "/api/v1/search",
    query: z.strictObject({
      /**
       * Words to find in names and descriptions, ignoring case. Left out,
       * everything the person may see is listed, the most recently changed
       * first.
       */
      q: searchWordsSchema.optional(),
      type: z.enum(["collection", "question", "dashboard"]).optional(),
      ...partQueryShape,
    }),
    response: z.strictObject({ items: z.array(itemSchema), ...partShape }),
    summary:
      "Collections, dashboards, and questions whose name or description holds the words, among those the person may see, a part at a time: the name that is the words first, then names starting with them, then names holding them, then descriptions; among equals collections, then dashboards, then questions, and of each kind those in shared collections before the person's own; without words, the most recently changed first.",
  }),
  collections: defineRoute({
    method: "GET",
    path: "/api/v1/search/collections",
    query: z.strictObject({
      /** Words to find in collections' names and descriptions, ignoring case. */
      q: searchWordsSchema,
      ...partQueryShape,
    }),
    response: z.strictObject({ collections: z.array(collectionMatchSchema), ...partShape }),
    summary:
      "Collections whose name or description holds the words, among those the person may see and not in the trash, in the order `search` gives them, a part at a time; each as the tree lists it, with where it is.",
  }),
  tables: defineRoute({
    method: "GET",
    path: "/api/v1/search/tables",
    query: z.strictObject({
      /** Words to find in tables' names and display names, ignoring case. */
      q: searchWordsSchema,
      ...partQueryShape,
    }),
    response: z.strictObject({ tables: z.array(tableMatchSchema), ...partShape }),
    summary:
      "Tables of any data source whose name holds the words, among those the person may start a question on (shown in the data model, `query` on the table, an engine that builds questions), a part at a time: the name that is the words first, then names starting with them, then the rest.",
  }),
  recents: defineRoute({
    method: "GET",
    path: "/api/v1/recents",
    query: z.strictObject({ type: z.enum(["question", "dashboard"]).optional() }),
    response: z.strictObject({ items: z.array(openedItemSchema) }),
    summary:
      "The questions and dashboards the person opened recently, or those of one kind, newest first, among what they may still see.",
  }),
};
