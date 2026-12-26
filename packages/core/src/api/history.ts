import { z } from "zod";
import { idSchema } from "../ids.ts";
import { defineRoute } from "../route.ts";
import { instantSchema, partQueryShape, partShape, personSummarySchema } from "./common.ts";
import { dashboardSchema } from "./dashboards.ts";
import { questionSnapshotSchema } from "./questions.ts";

/** One history belongs to one question or dashboard. */
export const historyTargetSchema = z.strictObject({
  kind: z.enum(["question", "dashboard"]),
  id: idSchema,
});
/** Identifies a history without naming a revision. */
export type HistoryTarget = z.infer<typeof historyTargetSchema>;

const revision = z.number().int().positive().max(2147483647);
const stamp = {
  revision,
  at: instantSchema,
  /** Who made it; null for someone who was removed, and for Novi itself. */
  by: personSummarySchema.nullable(),
  /** Novi made it itself: a card went with its question when the trash emptied. */
  automatic: z.literal(true).optional(),
  restoredFrom: instantSchema.nullable(),
};

const comparison = z.strictObject({
  before: z.string(),
  after: z.string(),
  native: z.boolean(),
});

/** Only what the reader may learn of a change, never a raw snapshot. */
export const historyEntrySchema = z.strictObject({
  ...stamp,
  available: z.boolean(),
  links: z.array(z.string()).optional(),
  changes: z.array(z.string()),
  query: comparison.nullable(),
});
/** A row in a history, newest first. */
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

/** A version holds content alone. Its place and its permissions belong to the present. */
export const pastVersionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...stamp,
    kind: z.literal("question"),
    canRestore: z.boolean(),
    question: questionSnapshotSchema.pick({
      name: true,
      description: true,
      query: true,
      visualization: true,
      resultColumns: true,
    }),
    sentence: z.string().nullable(),
  }),
  z.strictObject({
    ...stamp,
    kind: z.literal("dashboard"),
    canRestore: z.boolean(),
    dashboard: dashboardSchema.pick({
      name: true,
      description: true,
      parameters: true,
      tabs: true,
      cards: true,
      questions: true,
    }),
  }),
]);
/** A version of the content as the reader may see it today. */
export type PastVersion = z.infer<typeof pastVersionSchema>;

/** Access is checked afresh for a part of the list and for an individual version. */
export const historyRoutes = {
  list: defineRoute({
    method: "GET",
    path: "/api/v1/history/:kind/:id",
    params: historyTargetSchema,
    query: z.strictObject(partQueryShape),
    response: z.strictObject({ entries: z.array(historyEntrySchema), ...partShape }),
    summary: "Changes to a question or dashboard the reader may see, newest first.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/history/:kind/:id/:version",
    params: historyTargetSchema.extend({
      version: z.coerce.number<number>().int().positive().max(2147483647),
    }),
    response: pastVersionSchema,
    summary: "One revision, with questions and query text limited to what the reader may see.",
  }),
};
