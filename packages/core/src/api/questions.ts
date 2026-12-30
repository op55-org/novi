import { z } from "zod";
import { errorBodySchema } from "../errors.ts";
import { idSchema } from "../ids.ts";
import { nameCharacterProblem } from "../names.ts";
import { tagIssue } from "../parameter-input.ts";
import { querySchema } from "../query.ts";
import { queryColumnSchema } from "../result.ts";
import { defineRoute } from "../route.ts";
import { jsonSchema } from "../types.ts";
import {
  collectionAudienceSchema,
  contentActionsSchema,
  movePreviewQuerySchema,
  movePreviewSchema,
} from "./collections.ts";
import {
  descriptionSchema,
  entityNameSchema,
  idParamsSchema,
  instantSchema,
  okSchema,
  personSummarySchema,
  restoreVersionSchema,
} from "./common.ts";
import { confirmedDeletionSchema, deletionPreviewSchema } from "./deletion.ts";

/**
 * Questions: a saved query, its visualization, and the columns it returns.
 * A question is in a collection or belongs to one dashboard (then it is
 * shared with that dashboard and judged by its collection).
 *
 * Every change (a save, a move, the trash, a restore) sends the `revision`
 * the client read and raises it; a change over a newer one is refused with
 * `conflict`, and the client reloads.
 */

/**
 * How a question is drawn: a visualization id from `@novi/viz`, or `auto`
 * until someone picks one. Settings are stored sparse: only what someone
 * changed. `version` is the version of the shape the visualization stores
 * its settings in, as its implementation declares it; left out for 1, so
 * settings saved before there were versions read as 1. A visualization
 * brings older settings up to its own and does not draw newer ones.
 */
export const visualizationSchema = z.strictObject({
  type: z.string().min(1).max(64),
  settings: z.record(z.string().max(128), jsonSchema),
  version: z.number().int().min(1).max(1_000_000).optional(),
});
export type Visualization = z.infer<typeof visualizationSchema>;

/** Where a chart's settings keep the names a person gives columns: `settings.columns[column].title`. */
export const COLUMN_SETTINGS_KEY = "columns";
/** Where they keep the names a person gives series: `settings.seriesSettings[series].title`. */
export const SERIES_SETTINGS_KEY = "seriesSettings";

/** A measure can share a value axis on either side or have one to itself. */
export const seriesAxisSchema = z.enum(["left", "right", "own"]);
/** A measure's stored choice of value axis. */
export type SeriesAxis = z.infer<typeof seriesAxisSchema>;

/** The names a person gives inside a chart's settings, by where they are kept. */
const OWN_NAMES: readonly { key: string; what: string }[] = [
  { key: COLUMN_SETTINGS_KEY, what: "A column's name" },
  { key: SERIES_SETTINGS_KEY, what: "A series' name" },
];

/**
 * A visualization as a save sends it: the names a person gives columns and
 * series held to the rule for names, and each axis to its choices. Read
 * as stored (`visualizationSchema`) so the panel can say what it cannot use.
 */
export const visualizationInputSchema = visualizationSchema.superRefine(
  (visualization, context) => {
    for (const { key, what } of OWN_NAMES) {
      const entries = visualization.settings[key];
      if (entries === null || typeof entries !== "object" || Array.isArray(entries)) continue;
      for (const [name, entry] of Object.entries(entries)) {
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (
          key === SERIES_SETTINGS_KEY &&
          entry.axis !== undefined &&
          !seriesAxisSchema.safeParse(entry.axis).success
        ) {
          context.addIssue({
            code: "custom",
            message: "Choose left, right, or own for a measure’s axis.",
            path: ["settings", key, name, "axis"],
          });
        }
        const title = entry.title;
        if (typeof title !== "string") continue;
        const problem = nameCharacterProblem(title, what);
        if (problem !== null) {
          context.addIssue({
            code: "custom",
            message: problem,
            path: ["settings", key, name, "title"],
          });
        }
      }
    }
  },
);

/**
 * A query as a save sends it: each variable's default one its runs can use
 * (`tagIssue`). Read as stored (`querySchema`), so one saved with another
 * can be opened and mended.
 */
export const queryInputSchema = querySchema.superRefine((query, context) => {
  if (query.type !== "native") return;
  for (const [index, tag] of query.tags.entries()) {
    const issue = tagIssue(tag);
    if (issue) context.addIssue({ code: "custom", ...issue, path: ["tags", index, ...issue.path] });
  }
});

export const AUTO_VISUALIZATION: Visualization = { type: "auto", settings: {} };

/** The columns a question returns, as `describe()` gave them when it was saved. */
export const resultColumnsSchema = z.array(queryColumnSchema).max(2000);

/**
 * The most a question's query and drawing may take together, as JSON; a
 * question that needs more is refused, saying so. It keeps every list,
 * run, and history entry of questions within a known size.
 */
export const MAX_QUESTION_BYTES = 256 * 1024;

/**
 * A variable a question's SQL cannot run without. It has its value from
 * what the run gives it, or else from its default.
 */
export const neededVariableSchema = z.strictObject({
  name: z.string().min(1).max(64),
  /** What it is called on screen. */
  label: z.string(),
  hasDefault: z.boolean(),
});
export type NeededVariable = z.infer<typeof neededVariableSchema>;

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
  /** The variables its SQL cannot run without; absent where there are none. */
  needs: z.array(neededVariableSchema).optional(),
  revision: z.number().int().min(1),
  archived: z.boolean(),
  createdBy: personSummarySchema.nullable(),
  updatedBy: personSummarySchema.nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  /** What the person may do to it. */
  actions: contentActionsSchema,
  /** May also change its query: `actions.edit`, and `query` on its data (and `native` for SQL). */
  canEditQuery: z.boolean(),
  /** Who can open it: who can open what is in its collection, or its dashboard's. */
  audience: collectionAudienceSchema,
});
export type Question = z.infer<typeof questionSchema>;

/**
 * A question as a change answers it to someone who may change it but not
 * see it (they may edit its collection, not read its data): where it is
 * and what they may do, and nothing of its query or chart.
 */
export const questionOutlineSchema = z.strictObject({
  /** Says this is the outline, not the question. */
  outline: z.literal(true),
  id: idSchema,
  name: z.string(),
  collectionId: idSchema.nullable(),
  dashboardId: idSchema.nullable(),
  revision: z.number().int().min(1),
  archived: z.boolean(),
  actions: contentActionsSchema,
});

/** What a change to a question answers: the question, or its outline to someone who may not see it. */
export const changedQuestionSchema = z.union([questionSchema, questionOutlineSchema]);
export type ChangedQuestion = z.infer<typeof changedQuestionSchema>;

/** The revision a change was read at; a change since is refused with `conflict`. */
const revisionBody = { revision: z.number().int().min(1) };

/** The version of the snapshot format below; a snapshot of another is refused, not guessed at. */
export const QUESTION_SNAPSHOT_VERSION = 1;

/**
 * A question as one revision of it was saved: its public document, the
 * same at every revision, creation included. Kept in the history of
 * revisions; never what the person may do, which is decided when it is
 * read.
 */
export const questionSnapshotSchema = z.strictObject({
  version: z.literal(QUESTION_SNAPSHOT_VERSION),
  name: z.string(),
  description: z.string().nullable(),
  collectionId: idSchema.nullable(),
  dashboardId: idSchema.nullable(),
  query: querySchema,
  visualization: visualizationSchema,
  resultColumns: resultColumnsSchema,
  archived: z.boolean(),
});
export type QuestionSnapshot = z.infer<typeof questionSnapshotSchema>;

/**
 * How many questions not put in the trash are built directly on a question,
 * which stop running while it is in the trash: told only to someone who may
 * put it there or change its query, since it counts questions they may not
 * see.
 */
export const questionDependentsSchema = z.strictObject({
  count: z.number().int().min(0),
});
export type QuestionDependents = z.infer<typeof questionDependentsSchema>;

/** How many questions one request may read. */
export const QUESTIONS_PER_READ = 100;

/**
 * One of several questions read together: what reading it alone answers,
 * the question or the error it is refused with.
 */
export const questionReadSchema = z.union([
  z.strictObject({ question: questionSchema }),
  z.strictObject({ id: idSchema, error: errorBodySchema.shape.error }),
]);
export type QuestionRead = z.infer<typeof questionReadSchema>;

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
        query: queryInputSchema,
        visualization: visualizationInputSchema.optional(),
        /** The agent's draft the page opened this from, which saving it finishes (`draftRoutes`). */
        draftId: idSchema.optional(),
        /** The question this is saved as a copy of, and the revision of it the client read. */
        copyOf: z.strictObject({ id: idSchema, ...revisionBody }).optional(),
      })
      .refine((body) => (body.collectionId === undefined) !== (body.dashboardId === undefined), {
        message: "A question goes in a collection or on a dashboard: give one of the two.",
        path: ["collectionId"],
      }),
    response: questionSchema,
    summary:
      "Saves a new question in a collection. Needs `edit` there and `query` on the data it reads (`native` for SQL). A question that belongs to a dashboard is made by the dashboard's save; one given `dashboardId` is refused, and so is a query built on one that belongs to a dashboard. With `draftId`, finishes the person's own draft of that id, if it is still open; one another save finished already as another question refuses the save with `conflict` (`details.draftSaved`, and `details.savedAs` where the person may see it); any other id changes nothing. With `copyOf`, a column that the chart of that SQL question lost stays missing in the copy's; an id of no question the person may see changes nothing.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/questions/:id",
    params: idParamsSchema,
    response: questionSchema,
    summary: "One question. Needs `view` on its collection and on every table it reads.",
  }),
  read: defineRoute({
    method: "POST",
    path: "/api/v1/questions/read",
    body: z.strictObject({ ids: z.array(idSchema).min(1).max(QUESTIONS_PER_READ) }),
    response: z.strictObject({ questions: z.array(questionReadSchema) }),
    summary:
      "Several questions, in the order asked, each decided as reading it alone is: the question, or the error that would refuse it. Adds none of them to the person's recent items; reading one alone does.",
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
      query: queryInputSchema.optional(),
      visualization: visualizationInputSchema.optional(),
      /** The agent's draft the page opened these changes from, which saving them finishes. */
      draftId: idSchema.optional(),
    }),
    response: changedQuestionSchema,
    summary:
      "Saves changes and writes a revision. Refused with `conflict` when it changed since `revision`. With `draftId`, finishes the person's own draft of that id, if it is still open; one another save finished already as another question refuses the save with `conflict` (`details.draftSaved`, and `details.savedAs` where the person may see it); any other id changes nothing.",
  }),
  dependents: defineRoute({
    method: "GET",
    path: "/api/v1/questions/:id/dependents",
    params: idParamsSchema,
    response: questionDependentsSchema,
    summary:
      "How many questions not in the trash are built directly on this one. Answered to someone who may put it in the trash (for a dashboard's own question, edit its dashboard) or change its query; `forbidden` to anyone else who may see it.",
  }),
  restoreVersion: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/restore-version",
    params: idParamsSchema,
    body: restoreVersionSchema,
    response: changedQuestionSchema,
    summary:
      "Saves the content of version over revision, keeping the question's current place and trash state.",
  }),
  movePreview: defineRoute({
    method: "GET",
    path: "/api/v1/questions/:id/move-preview",
    params: idParamsSchema,
    query: movePreviewQuerySchema,
    response: movePreviewSchema,
    summary:
      "What moving a question to `to` would do: whether the person may, decided as the move is, and who can open it there.",
  }),
  move: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/move",
    params: idParamsSchema,
    body: z.strictObject({ ...revisionBody, collectionId: idSchema }),
    response: changedQuestionSchema,
    summary:
      "Moves a question to another collection. Needs `edit` on both; a dashboard's question moves with its dashboard.",
  }),
  trash: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/trash",
    params: idParamsSchema,
    body: z.strictObject(revisionBody),
    response: changedQuestionSchema,
    summary: "Moves a question to the trash.",
  }),
  restore: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/restore",
    params: idParamsSchema,
    body: z.strictObject(revisionBody),
    response: changedQuestionSchema,
    summary:
      "Takes a question out of the trash. Refused while its collection or its dashboard is in the trash.",
  }),
  deletePreview: defineRoute({
    method: "GET",
    path: "/api/v1/questions/:id/delete-preview",
    params: idParamsSchema,
    response: deletionPreviewSchema,
    summary:
      "What deleting a question in the trash for good would take with it, and what stands in its way. Answered to who may delete it.",
  }),
  delete: defineRoute({
    method: "POST",
    path: "/api/v1/questions/:id/delete",
    params: idParamsSchema,
    body: confirmedDeletionSchema,
    response: okSchema,
    summary:
      "Deletes a question in the trash for good, as `delete-preview` said: all of it or none. Refused with `conflict` when it is not in the trash, when it or what goes with it changed since, and while a question or a public link that stays needs it.",
  }),
};
