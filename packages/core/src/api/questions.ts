import { z } from "zod";
import { idSchema } from "../ids.ts";
import { querySchema } from "../query.ts";
import { queryColumnSchema } from "../result.ts";
import { defineRoute } from "../route.ts";
import { jsonSchema } from "../types.ts";
import {
  descriptionSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
  personSummarySchema,
} from "./common.ts";

/**
 * Questions: a saved query, its visualization, and the columns it returns.
 * A question is in a collection or belongs to one dashboard (then it is
 * shared with that dashboard and judged by its collection).
 *
 * Saving sends the `revision` the client read; a save over a newer one is
 * refused with `conflict`, and the client reloads.
 */

/**
 * How a question is drawn: a visualization id from `@novi/viz`, or `auto`
 * until someone picks one. Settings are stored sparse: only what someone
 * changed.
 */
export const visualizationSchema = z.strictObject({
  type: z.string().min(1).max(64),
  settings: z.record(z.string().max(128), jsonSchema),
});
export type Visualization = z.infer<typeof visualizationSchema>;

export const AUTO_VISUALIZATION: Visualization = { type: "auto", settings: {} };

/** The columns a question returns, as `describe()` gave them when it was saved. */
export const resultColumnsSchema = z.array(queryColumnSchema).max(2000);

export const questionSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  /** The collection it is in; null when it belongs to a dashboard. */
  collectionId: idSchema.nullable(),
  /** The dashboard it belongs to; null when it is in a collection. */
  dashboardId: idSchema.nullable(),
  datasourceId: idSchema,
  query: querySchema,
  visualization: visualizationSchema,
  resultColumns: resultColumnsSchema,
  revision: z.number().int().min(1),
  archived: z.boolean(),
  createdBy: personSummarySchema.nullable(),
  updatedBy: personSummarySchema.nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  /** May change its name, description, and chart, move it, and trash it. */
  canEdit: z.boolean(),
  /** May also change its query: `edit` here and `query` on its data (and `native` for SQL). */
  canEditQuery: z.boolean(),
});
export type Question = z.infer<typeof questionSchema>;

/** Where a new question goes: a collection, or a dashboard it will belong to. */
const questionPlacement = z.union([
  z.strictObject({ collectionId: idSchema, dashboardId: z.undefined().optional() }),
  z.strictObject({ dashboardId: idSchema, collectionId: z.undefined().optional() }),
]);

export const questionRoutes = {
  create: defineRoute({
    method: "POST",
    path: "/api/v1/questions",
    body: z
      .strictObject({
        name: entityNameSchema,
        description: descriptionSchema.optional(),
        collectionId: idSchema.optional(),
        dashboardId: idSchema.optional(),
        query: querySchema,
        visualization: visualizationSchema.optional(),
        resultColumns: resultColumnsSchema.optional(),
      })
      .refine((body) => questionPlacement.safeParse(body).success, {
        message: "A question goes in a collection or on a dashboard: give one of the two.",
        path: ["collectionId"],
      }),
    response: questionSchema,
    summary:
      "Saves a new question. Needs `edit` where it goes and `query` on the data it reads (`native` for SQL).",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/questions/:id",
    params: idParamsSchema,
    response: questionSchema,
    summary: "One question. Needs `view` on its collection and on every table it reads.",
  }),
  update: defineRoute({
    method: "PATCH",
    path: "/api/v1/questions/:id",
    params: idParamsSchema,
    body: z.strictObject({
      /** The revision the client read. */
      revision: z.number().int().min(1),
      name: entityNameSchema.optional(),
      description: descriptionSchema.optional(),
      query: querySchema.optional(),
      visualization: visualizationSchema.optional(),
      resultColumns: resultColumnsSchema.optional(),
    }),
    response: questionSchema,
    summary:
      "Saves changes and writes a revision. Refused with `conflict` when someone saved since `revision`.",
  }),
  move: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/move",
    params: idParamsSchema,
    body: z.strictObject({ collectionId: idSchema }),
    response: questionSchema,
    summary:
      "Moves a question to another collection. Needs `edit` on both; a dashboard's question moves with its dashboard.",
  }),
  trash: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/trash",
    params: idParamsSchema,
    response: okSchema,
    summary: "Moves a question to the trash.",
  }),
  restore: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/restore",
    params: idParamsSchema,
    response: questionSchema,
    summary: "Takes a question out of the trash.",
  }),
};
