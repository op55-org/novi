import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { collectionMatchSchema, itemSchema } from "./collections.ts";
import { partQueryShape, partShape } from "./common.ts";

/** Search over what a person may see, and what they looked at recently. */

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

/**
 * Words to search names for. A NUL is refused here, before anything is
 * read: PostgreSQL's text holds none, so no name has one, and a statement
 * with one in it fails.
 */
const searchWordsSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (words) => !words.includes("\0"),
    "The words hold a hidden character (NUL) that no name can hold. Take it out and search again",
  );

export const searchRoutes = {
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
      "Collections, dashboards, and questions whose name or description holds the words, among those the person may see, a part at a time: the name that is the words first, then names starting with them, then names holding them, then descriptions; without words, the most recently changed first.",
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
    response: z.strictObject({ items: z.array(itemSchema) }),
    summary: "What the person opened recently, newest first, among what they may still see.",
  }),
};
