import { z } from "zod";
import { defineRoute } from "../route.ts";
import { itemSchema } from "./collections.ts";

/** Search over what a person may see, and what they looked at recently. */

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
      q: z.string().trim().min(1).max(200).optional(),
      type: z.enum(["collection", "question", "dashboard"]).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }),
    response: z.strictObject({ items: z.array(itemSchema) }),
    summary:
      "Collections, dashboards, and questions whose name or description holds the words, among those the person may see; without words, the most recently changed of them.",
  }),
  recents: defineRoute({
    method: "GET",
    path: "/api/v1/recents",
    response: z.strictObject({ items: z.array(itemSchema) }),
    summary: "What the person opened recently, newest first, among what they may still see.",
  }),
};
