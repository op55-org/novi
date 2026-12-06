import { z } from "zod";
import { defineRoute } from "../route.ts";
import { itemSchema } from "./collections.ts";
import { partQueryShape, partShape } from "./common.ts";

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
      ...partQueryShape,
    }),
    response: z.strictObject({ items: z.array(itemSchema), ...partShape }),
    summary:
      "Collections, dashboards, and questions whose name or description holds the words, among those the person may see, a part at a time: the name that is the words first, then names starting with them, then names holding them, then descriptions; without words, the most recently changed first.",
  }),
  recents: defineRoute({
    method: "GET",
    path: "/api/v1/recents",
    response: z.strictObject({ items: z.array(itemSchema) }),
    summary: "What the person opened recently, newest first, among what they may still see.",
  }),
};
