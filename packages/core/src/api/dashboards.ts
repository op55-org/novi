import { z } from "zod";
import { idSchema } from "../ids.ts";
import { heldAsName } from "../names.ts";
import { parameterIssue } from "../parameter-input.ts";
import { parameterSchema, parameterTargetSchema, querySchema } from "../query.ts";
import { queryColumnSchema } from "../result.ts";
import { defineRoute } from "../route.ts";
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
  placeNameSchema,
  restoreVersionSchema,
  safeUrlSchema,
} from "./common.ts";
import { confirmedDeletionSchema, deletionPreviewSchema } from "./deletion.ts";
import {
  neededVariableSchema,
  queryInputSchema,
  visualizationInputSchema,
  visualizationSchema,
} from "./questions.ts";

/**
 * Dashboards: cards on a 24-column grid, in tabs, with parameters (the
 * filter bar) wired to question cards. A dashboard is read and saved as one
 * document; every change (a save, a move, the trash, a restore) sends the
 * revision it was read at and raises it, and a change over a newer one is
 * refused with `conflict`.
 */

/** Columns of the dashboard grid. */
export const DASHBOARD_COLUMNS = 24;

const layoutShape = {
  /** Made by the client (`newId()`) for a new card, so the document can refer to it before it is saved. */
  id: idSchema,
  /** The tab it is on; null when the dashboard has no tabs. */
  tabId: idSchema.nullable(),
  /** Column of its left edge, from 0. */
  x: z
    .number()
    .int()
    .min(0)
    .max(DASHBOARD_COLUMNS - 1),
  /** Row of its top edge, from 0. */
  y: z.number().int().min(0).max(10_000),
  /** Width in columns. */
  w: z.number().int().min(1).max(DASHBOARD_COLUMNS),
  /** Height in rows. */
  h: z.number().int().min(1).max(200),
};

/** What a question card changes about its question, on this dashboard only. */
export const cardOverridesSchema = z.strictObject({
  title: z.string().trim().max(255).nullable().optional(),
  /** Replaces the question's visualization on this card. */
  visualization: visualizationSchema.optional(),
});
export type CardOverrides = z.infer<typeof cardOverridesSchema>;

/** One parameter wired to a question card. */
export const cardWiringSchema = z.strictObject({
  parameterId: z.string().min(1).max(64),
  target: parameterTargetSchema,
});
export type CardWiring = z.infer<typeof cardWiringSchema>;

/** A card as the client saves it. */
export const cardInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...layoutShape,
    kind: z.literal("question"),
    questionId: idSchema,
    overrides: cardOverridesSchema.optional(),
    wiring: z.array(cardWiringSchema).max(100).optional(),
  }),
  /** Markdown, rendered through a sanitizer. */
  z.strictObject({ ...layoutShape, kind: z.literal("text"), text: z.string().max(20_000) }),
  z.strictObject({ ...layoutShape, kind: z.literal("heading"), text: z.string().max(255) }),
  z.strictObject({
    ...layoutShape,
    kind: z.literal("link"),
    url: safeUrlSchema,
    title: z.string().max(255).optional(),
  }),
]);
export type CardInput = z.infer<typeof cardInputSchema>;

/** A card's title as a save sends it. */
const cardTitleInputSchema = heldAsName(z.string().trim().max(255), "The card's title");

/**
 * A card as a save sends it: what it shows as a name (its title, a
 * heading, the names its chart's settings give columns) held to the rule
 * for names. A card is read as it is stored (`cardInputSchema`).
 */
export const cardSaveSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...layoutShape,
    kind: z.literal("question"),
    questionId: idSchema,
    overrides: z
      .strictObject({
        title: cardTitleInputSchema.nullable().optional(),
        visualization: visualizationInputSchema.optional(),
      })
      .optional(),
    wiring: z.array(cardWiringSchema).max(100).optional(),
  }),
  z.strictObject({ ...layoutShape, kind: z.literal("text"), text: z.string().max(20_000) }),
  z.strictObject({
    ...layoutShape,
    kind: z.literal("heading"),
    text: heldAsName(z.string().max(255), "The heading"),
  }),
  z.strictObject({
    ...layoutShape,
    kind: z.literal("link"),
    url: safeUrlSchema,
    title: heldAsName(z.string().max(255), "The card's title").optional(),
  }),
]);

/**
 * A filter as a save sends it: its label held to the rule for names, and
 * its settings to what a filter of its kind can do (`parameterIssue`). A
 * filter is read as it is stored (`parameterSchema`).
 */
export const parameterInputSchema = parameterSchema
  .extend({
    name: heldAsName(z.string().min(1).max(255), "The filter's label"),
  })
  .superRefine((parameter, ctx) => {
    const issue = parameterIssue(parameter);
    if (issue) ctx.addIssue({ code: "custom", ...issue });
  });

export const tabSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(255),
});
export type Tab = z.infer<typeof tabSchema>;

/** A tab as a save sends it, its name held to the rule for every name. */
export const tabInputSchema = z.strictObject({
  id: idSchema,
  name: placeNameSchema("The tab's name"),
});

/**
 * A card's question as the dashboard shows it: enough to draw the card. A
 * person who may not see the question gets `available: false` and nothing
 * else of it: no name, no query, no wiring. One they may see that cannot
 * be shown (it is in the trash, or was saved by a newer version of Novi)
 * is unavailable too, with `message` saying why and what to do.
 */
export const cardQuestionSchema = z.discriminatedUnion("available", [
  z.strictObject({
    available: z.literal(true),
    name: z.string(),
    description: z.string().nullable(),
    queryType: z.enum(["structured", "native"]),
    datasourceId: idSchema,
    visualization: visualizationSchema,
    resultColumns: z.array(queryColumnSchema),
    /**
     * The variables its SQL cannot run without, so the card says which value
     * is missing and is not run without it; absent where there are none.
     */
    needs: z.array(neededVariableSchema).optional(),
    /** Whether it belongs to this dashboard rather than to a collection. */
    ownedByDashboard: z.boolean(),
    canEdit: z.boolean(),
    /** The question's revision: a card's answer for another revision is out of date. */
    revision: z.number().int().min(1),
    /**
     * Who can open the question: who can open what is in its collection,
     * or the dashboard's, for one of its own. A dashboard's readers who
     * are not among them see the card as unavailable.
     */
    audience: collectionAudienceSchema,
  }),
  z.strictObject({
    available: z.literal(false),
    /** Why a question the person may see is not shown; absent when they may not see it. */
    message: z.string().max(500).optional(),
  }),
]);
export type CardQuestion = z.infer<typeof cardQuestionSchema>;

/**
 * A question that belongs to the dashboard, as the dashboard's document
 * reads and saves it. It is made, changed, and put in the trash only by
 * the dashboard's save, so discarding the dashboard's changes discards
 * its changes too.
 */
export const ownedQuestionSchema = z.strictObject({
  /** Made by the client (`newId()`) for a question this save makes, so cards can show it. */
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  query: querySchema,
  visualization: visualizationSchema,
  /** The revision read; absent for a question this save makes. */
  revision: z.number().int().min(1).optional(),
});
export type OwnedQuestion = z.infer<typeof ownedQuestionSchema>;

/** A question that belongs to a dashboard as its save sends it, held to what a question's own save is. */
export const ownedQuestionInputSchema = ownedQuestionSchema.extend({
  name: entityNameSchema,
  description: descriptionSchema,
  query: queryInputSchema,
  visualization: visualizationInputSchema,
});

/**
 * The most a dashboard's document may take without the questions that
 * belong to it (each is held to `MAX_QUESTION_BYTES`), as JSON; a
 * dashboard that needs more is refused, saying so.
 */
export const MAX_DASHBOARD_BYTES = 1024 * 1024;

/** A card as the dashboard document returns it. */
export const cardSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...layoutShape,
    kind: z.literal("question"),
    questionId: idSchema,
    question: cardQuestionSchema,
    /** Empty for a card whose question is not available to the person. */
    overrides: cardOverridesSchema,
    wiring: z.array(cardWiringSchema),
  }),
  z.strictObject({ ...layoutShape, kind: z.literal("text"), text: z.string() }),
  z.strictObject({ ...layoutShape, kind: z.literal("heading"), text: z.string() }),
  z.strictObject({
    ...layoutShape,
    kind: z.literal("link"),
    url: z.string(),
    title: z.string().optional(),
  }),
]);
export type Card = z.infer<typeof cardSchema>;

export const dashboardSchema = z.strictObject({
  id: idSchema,
  name: z.string(),
  description: z.string().nullable(),
  collectionId: idSchema,
  parameters: z.array(parameterSchema),
  tabs: z.array(tabSchema),
  cards: z.array(cardSchema),
  /** The questions that belong to it, shown by its cards, that the person may see. */
  questions: z.array(ownedQuestionSchema),
  revision: z.number().int().min(1),
  archived: z.boolean(),
  createdBy: personSummarySchema.nullable(),
  updatedBy: personSummarySchema.nullable(),
  createdAt: instantSchema,
  updatedAt: instantSchema,
  /** What the person may do to it; `edit` and `rename` are saving the document. */
  actions: contentActionsSchema,
  /** Who can open it: who can open what is in its collection. */
  audience: collectionAudienceSchema,
  /**
   * How many of its cards a copy this person makes of it leaves out, as it
   * is now (`copiedDashboardSchema`): 0 for one in the trash, which is not
   * copied.
   */
  copyLeavesOut: z.number().int().min(0),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

/** A copy of a dashboard, and what of the first one is not on it. */
export const copiedDashboardSchema = z.strictObject({
  dashboard: dashboardSchema,
  /**
   * How many cards were left out: those of a question the person may not
   * see, and those of the dashboard's own that are built on a question of a
   * dashboard that is not in the copy (one they may not see, or in the
   * trash).
   */
  leftOut: z.number().int().min(0),
});
export type CopiedDashboard = z.infer<typeof copiedDashboardSchema>;

/**
 * A dashboard as a change of its place answers it when its document cannot
 * be read by this version of Novi (it was saved by a newer one): where it
 * is, its revision, and what the person may do.
 */
export const dashboardOutlineSchema = z.strictObject({
  /** Says this is the outline, not the dashboard. */
  outline: z.literal(true),
  id: idSchema,
  name: z.string(),
  collectionId: idSchema,
  revision: z.number().int().min(1),
  archived: z.boolean(),
  actions: contentActionsSchema,
});
export type DashboardOutline = z.infer<typeof dashboardOutlineSchema>;

/** What moving a dashboard, or putting it in the trash or taking it out, answers. */
export const changedDashboardSchema = z.union([dashboardSchema, dashboardOutlineSchema]);
export type ChangedDashboard = z.infer<typeof changedDashboardSchema>;

/**
 * The whole dashboard as the client saves it. Tabs and cards missing from
 * it are removed. A card whose question the person may not see keeps its
 * question, overrides, and wiring whatever the client sends; only its place
 * changes, or it is removed.
 *
 * `questions` are the questions that belong to the dashboard, each shown
 * by a card: one without a revision is made; one whose document differs
 * from what is stored is changed, refused with `conflict` when it changed
 * since its revision; one left out is kept as it is. A question that
 * belonged to the dashboard at the revision read and that no card shows
 * any more goes to the trash.
 */
export const dashboardDocumentSchema = z.strictObject({
  revision: z.number().int().min(1),
  name: entityNameSchema,
  description: descriptionSchema,
  parameters: z.array(parameterInputSchema).max(50),
  tabs: z.array(tabInputSchema).max(50),
  cards: z.array(cardSaveSchema).max(500),
  questions: z.array(ownedQuestionInputSchema).max(500).optional(),
});
export type DashboardDocument = z.infer<typeof dashboardDocumentSchema>;

/** The version of the snapshot format below; a snapshot of another is refused, not guessed at. */
export const DASHBOARD_SNAPSHOT_VERSION = 2;

const dashboardSnapshotBase = {
  name: z.string(),
  description: z.string().nullable(),
  collectionId: idSchema,
  parameters: z.array(parameterSchema),
  tabs: z.array(tabSchema),
  cards: z.array(cardInputSchema),
  archived: z.boolean(),
};

/**
 * A dashboard as one revision of it was saved: its public document (the
 * cards as saved, with every card's question, overrides, and wiring), the
 * same at every revision, creation included. Version 2, which is written,
 * names the questions that belong to it by id and revision, whose documents
 * are in their own history; version 1 held their documents, and is read.
 */
export const dashboardSnapshotSchema = z.discriminatedUnion("version", [
  z.strictObject({
    version: z.literal(1),
    ...dashboardSnapshotBase,
    questions: z.array(ownedQuestionSchema.required({ revision: true })),
  }),
  z.strictObject({
    version: z.literal(DASHBOARD_SNAPSHOT_VERSION),
    ...dashboardSnapshotBase,
    /** The questions that belong to it, shown by its cards, each at the revision it then had. */
    questions: z.array(z.strictObject({ id: idSchema, revision: z.number().int().min(1) })),
  }),
]);
export type DashboardSnapshot = z.infer<typeof dashboardSnapshotSchema>;

/** The name and destination of a blank dashboard or the start of a dashboard draft. */
export const dashboardStartSchema = z.strictObject({
  name: entityNameSchema,
  description: descriptionSchema.optional(),
  collectionId: idSchema,
});

const firstDocumentSchema = dashboardDocumentSchema.omit({ revision: true }).extend({
  collectionId: idSchema,
  draftId: idSchema.optional(),
});
type CreateInput = z.input<typeof dashboardStartSchema> | z.input<typeof firstDocumentSchema>;
type CreateOutput = z.output<typeof dashboardStartSchema> | z.output<typeof firstDocumentSchema>;
const documentKeys = Object.keys(firstDocumentSchema.shape).filter(
  (key) => !Object.hasOwn(dashboardStartSchema.shape, key),
);

// An incomplete document must never become an empty dashboard. Select its
// strict schema before parsing so each issue keeps its field and its words.
const dashboardCreateSchema = z.transform((body: CreateInput, context): CreateOutput => {
  const whole =
    typeof body === "object" &&
    body !== null &&
    documentKeys.some((key) => Object.hasOwn(body, key));
  const parsed = (whole ? firstDocumentSchema : dashboardStartSchema).safeParse(body);
  if (parsed.success) return parsed.data;
  for (const { path, message } of parsed.error.issues)
    context.addIssue({ code: "custom", path, message });
  return z.NEVER;
});

export const dashboardRoutes = {
  create: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards",
    body: dashboardCreateSchema,
    response: dashboardSchema,
    summary:
      "Makes a dashboard in a collection the person may edit. Its first revision holds the whole document when given. A draftId finishes the person's draft as for a save.",
  }),
  get: defineRoute({
    method: "GET",
    path: "/api/v1/dashboards/:id",
    params: idParamsSchema,
    response: dashboardSchema,
    summary:
      "The dashboard document. Needs `view` on its collection; each card's question is shown only to those who may see it.",
  }),
  save: defineRoute({
    method: "PUT",
    path: "/api/v1/dashboards/:id",
    params: idParamsSchema,
    body: dashboardDocumentSchema.extend({
      /** The agent's draft the editor opened these changes from, which saving them finishes. */
      draftId: idSchema.optional(),
    }),
    response: dashboardSchema,
    summary:
      "Saves the whole document and writes a revision. Refused with `conflict` when someone saved since `revision`. With `draftId`, finishes the person's own draft of that id, if it is still open; one another save finished already as another dashboard refuses the save with `conflict` (`details.draftSaved`, and `details.savedAs` where the person may see it); any other id changes nothing.",
  }),
  copy: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/copy",
    params: idParamsSchema,
    /** The copy's name and collection. Without a description it keeps the dashboard's; null is none. */
    body: dashboardStartSchema.extend({ revision: z.number().int().min(1) }),
    response: copiedDashboardSchema,
    summary:
      "Makes a copy of a dashboard as saved at `revision`, in a collection the person may edit: its layout, tabs, filters with their wiring, and copies of the questions that belong to it. Needs `view` on the dashboard. A card of a question the person may not see is left out, and so is one of a question that belongs to the dashboard and is built on a question of a dashboard that is not in the copy (one they may not see, or in the trash); `leftOut` says how many. A card of a question in a collection shows that same question, as it does here. A copy too large to save is refused.",
  }),
  restoreVersion: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/restore-version",
    params: idParamsSchema,
    body: restoreVersionSchema,
    response: dashboardSchema,
    summary:
      "Saves the content of version over revision, keeping the dashboard's current place and trash state.",
  }),
  movePreview: defineRoute({
    method: "GET",
    path: "/api/v1/dashboards/:id/move-preview",
    params: idParamsSchema,
    query: movePreviewQuerySchema,
    response: movePreviewSchema,
    summary:
      "What moving a dashboard to `to` would do: whether the person may, decided as the move is, who can open it there, and the questions in someone's own items that its cards show, which may move with it.",
  }),
  move: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/move",
    params: idParamsSchema,
    body: z.strictObject({
      revision: z.number().int().min(1),
      collectionId: idSchema,
      /**
       * Questions its cards show to move with it to the same collection,
       * each at the revision read: all of it is moved, or nothing.
       */
      questions: z
        .array(z.strictObject({ id: idSchema, revision: z.number().int().min(1) }))
        .max(200)
        .optional(),
    }),
    response: changedDashboardSchema,
    summary:
      "Moves a dashboard, with the questions that belong to it and those named in `questions`, to a collection, in one change: all of it or nothing. Where it is already, only the named questions move.",
  }),
  trash: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/trash",
    params: idParamsSchema,
    body: z.strictObject({ revision: z.number().int().min(1) }),
    response: changedDashboardSchema,
    summary: "Moves a dashboard, with the questions that belong to it, to the trash.",
  }),
  restore: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/restore",
    params: idParamsSchema,
    body: z.strictObject({ revision: z.number().int().min(1) }),
    response: changedDashboardSchema,
    summary: "Takes a dashboard out of the trash. Refused while its collection is in the trash.",
  }),
  deletePreview: defineRoute({
    method: "GET",
    path: "/api/v1/dashboards/:id/delete-preview",
    params: idParamsSchema,
    response: deletionPreviewSchema,
    summary:
      "What deleting a dashboard in the trash for good would take with it, its own questions included, and what stands in its way. Answered to who may delete it.",
  }),
  delete: defineRoute({
    method: "POST",
    path: "/api/v1/dashboards/:id/delete",
    params: idParamsSchema,
    body: confirmedDeletionSchema,
    response: okSchema,
    summary:
      "Deletes a dashboard in the trash for good, with the questions that belong to it, as `delete-preview` said: all of it or none. Refused with `conflict` when it is not in the trash, when it or what goes with it changed since, and while something that stays needs one of its questions.",
  }),
};
