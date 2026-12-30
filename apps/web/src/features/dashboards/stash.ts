import {
  cardOverridesSchema,
  cardSchema,
  idSchema,
  type NeededVariable,
  neededVariableSchema,
  type OwnedQuestion,
  ownedQuestionSchema,
  parameterSchema,
  type QueryColumn,
  queryColumnSchema,
  tabSchema,
} from "@novi/core";
import { z } from "zod";
import type { KeptIn, KeptWork } from "../../app/keep.ts";
import type { DashboardDraft } from "./document.ts";

/**
 * A dashboard being edited, kept while the person builds a new question
 * for it, so they come back to their changes with the question placed;
 * when their session ended without their asking, so their next sign-in
 * brings the changes back; and while a save of them is on its way or
 * waits for the person's choice, so a reload brings them back as they
 * were. In memory first, and in session storage so a reload survives (see
 * `KeptWork`). Kept as long as the page building the question is open and
 * for an hour after it was left, and until the person signs in again or
 * chooses otherwise; read as any outside input is: checked against the
 * schemas a dashboard is read under (`readDraft`).
 */
export interface StashedEdit {
  /** The revision the changes were made on. */
  revision: number;
  /** The dashboard as it was read, for putting the changes on a newer save. */
  base: DashboardDraft;
  draft: DashboardDraft;
  tabId: string | null;
  /** Kept because the session ended: kept however long the person takes to sign in again. */
  forSignIn?: boolean | undefined;
  /**
   * Kept because a save of the changes was sent and not answered yet
   * (`sent`), or was refused because someone else saved first and waits
   * for the person's choice (`asked`): kept until it is saved or chosen.
   */
  saving?: "sent" | "asked" | undefined;
  /** The agent's draft the changes were opened from (`EditorState.fromDraft`). */
  fromDraft?: string | undefined;
  /** The page building a question for it is open (`holdStashedEdit`): kept whatever its age. */
  building?: boolean | undefined;
  /** Saved questions the person chose for the dashboard that are not on it yet. */
  confirmed?: KeptChoice[] | undefined;
  /**
   * What was open where the dashboard was first saved, for its own page to
   * open too: the panel, and the text cards being written (by id).
   */
  panel?: Panel | undefined;
  writing?: string[] | undefined;
  at: number;
}

const chosenQuestionSchema = z.strictObject({ id: idSchema, name: z.string().nullable() });

/** What a person chose to put on a dashboard, as its kept changes hold it. */
const keptChoiceSchema = z.discriminatedUnion("kind", [
  /** Saved questions, each for a new card on a tab, in the order chosen. */
  z.strictObject({
    kind: z.literal("add"),
    questions: z.array(chosenQuestionSchema).min(1),
    tabId: z.string().nullable(),
  }),
  /** A saved question for a card, in place of the one it shows. */
  z.strictObject({
    kind: z.literal("replace"),
    question: chosenQuestionSchema,
    cardId: z.string(),
  }),
]);
export type KeptChoice = z.infer<typeof keptChoiceSchema>;

/** The panel beside the dashboard: a filter's settings, or how a card is drawn. */
const panelSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("filter"), id: z.string() }),
  z.strictObject({ kind: z.literal("visualization"), cardId: z.string() }),
]);
export type Panel = z.infer<typeof panelSchema>;

const key = (dashboardId: string) => `dashboard-edit.${dashboardId}`;
const HOUR = 60 * 60 * 1000;

/**
 * Keeps a dashboard's changes, and says where (`KeptWork.put`): in memory
 * alone, a reload loses them; kept nowhere (null), the page must not be
 * left.
 */
export function stashEdit(
  keep: KeptWork,
  dashboardId: string,
  edit: Omit<StashedEdit, "at">,
): KeptIn | null {
  return keep.put(key(dashboardId), { ...edit, at: Date.now() });
}

/** Where a dashboard's kept changes are, for a page that shows them (`useShownKept`). */
export function stashedEditKey(dashboardId: string): string {
  return key(dashboardId);
}

/** The changes kept for a dashboard; null when there are none, they are old, or they do not read as a draft. */
export function peekStashedEdit(keep: KeptWork, dashboardId: string): StashedEdit | null {
  const kept = readStashedEdit(keep, dashboardId);
  if (!kept) return null;
  const waits = kept.forSignIn || kept.building || kept.saving !== undefined;
  return !waits && Date.now() - kept.at > HOUR ? null : kept;
}

/** The changes kept for a dashboard, whatever their age. */
function readStashedEdit(keep: KeptWork, dashboardId: string): StashedEdit | null {
  const json = keep.get(key(dashboardId));
  if (typeof json !== "object" || json === null) return null;
  const kept = json as Record<string, unknown>;
  if (typeof kept.revision !== "number" || typeof kept.at !== "number") return null;
  const saving = kept.saving === "sent" || kept.saving === "asked" ? kept.saving : undefined;
  if (kept.tabId !== null && typeof kept.tabId !== "string") return null;
  const base = readDraft(kept.base);
  const draft = readDraft(kept.draft);
  if (!base || !draft) return null;
  // One not made yet has no revision, and its draft's id is what it is kept under.
  if (draft.creatingIn !== undefined && (kept.fromDraft !== dashboardId || kept.revision !== 0))
    return null;
  const fromDraft = kept.fromDraft;
  if (fromDraft !== undefined && !idSchema.safeParse(fromDraft).success) return null;
  const confirmed = z.array(keptChoiceSchema).optional().safeParse(kept.confirmed);
  const panel = panelSchema.optional().safeParse(kept.panel);
  const writing = z.array(z.string()).optional().safeParse(kept.writing);
  if (!confirmed.success || !panel.success || !writing.success) return null;
  return {
    revision: kept.revision,
    at: kept.at,
    tabId: kept.tabId,
    forSignIn: kept.forSignIn === true,
    ...(saving ? { saving } : {}),
    ...(kept.building === true ? { building: true } : {}),
    ...(confirmed.data?.length ? { confirmed: confirmed.data } : {}),
    ...(panel.data ? { panel: panel.data } : {}),
    ...(writing.data?.length ? { writing: writing.data } : {}),
    ...(typeof fromDraft === "string" ? { fromDraft } : {}),
    base,
    draft,
  };
}

/**
 * The session ended unasked while the person builds a question for a
 * dashboard: its kept changes wait for their next sign-in, however long.
 * Whether there are any.
 */
export function keepStashedEditForSignIn(keep: KeptWork, dashboardId: string): boolean {
  const kept = peekStashedEdit(keep, dashboardId);
  if (!kept) return false;
  if (kept.forSignIn) return true;
  const { at: _at, ...edit } = kept;
  return stashEdit(keep, dashboardId, { ...edit, forSignIn: true }) !== null;
}

/**
 * Keeps a dashboard's changes for as long as the page building a question
 * for it is open, however long that is, and brings back ones that aged
 * while the person was elsewhere. The page calls what it returns when it
 * is left: their hour starts then.
 */
export function holdStashedEdit(keep: KeptWork, dashboardId: string): () => void {
  const mark = (building: boolean) => {
    const kept = readStashedEdit(keep, dashboardId);
    if (!kept || (!building && !kept.building)) return;
    const { at: _at, building: _building, ...edit } = kept;
    stashEdit(keep, dashboardId, building ? { ...edit, building } : edit);
  };
  mark(true);
  return () => mark(false);
}

/**
 * Whether what is kept under `id` is of a dashboard not made yet, whose
 * editor is at its draft's address: read even where the rest is too old,
 * or not readable, to open with.
 */
export function keptUnmade(keep: KeptWork, id: string): boolean {
  const json = keep.get(key(id));
  const draft = typeof json === "object" && json !== null && "draft" in json ? json.draft : null;
  return typeof draft === "object" && draft !== null && "creatingIn" in draft;
}

/** Forgets the changes kept for a dashboard, once they are back in its page. */
export function clearStashedEdit(keep: KeptWork, dashboardId: string): void {
  keep.remove(key(dashboardId));
}

/**
 * The dashboard's own question as the person left it on the question page,
 * for the dashboard's draft: one to add on a new card, or one of its own
 * changed. Nothing is saved until the dashboard is. The person confirmed
 * it, so it does not age: it is kept until its card is on the dashboard,
 * or they take it back.
 */
export interface ReturnedQuestion {
  question: Omit<OwnedQuestion, "revision">;
  /** Its columns, as the question page described them, for drawing its card before it runs. */
  resultColumns: QueryColumn[];
  /** The variables its SQL cannot run without, for its card to say which has no value. */
  needs?: NeededVariable[] | undefined;
}

const returnedQuestionSchema = z.object({
  question: ownedQuestionSchema.omit({ revision: true }),
  resultColumns: z.array(queryColumnSchema),
  needs: z.array(neededVariableSchema).optional(),
});

const returnKey = (dashboardId: string) => `dashboard-return.${dashboardId}`;

/** Where a question built for a dashboard is kept, for a page that waits for it (`useShownKept`). */
export function returnedQuestionKey(dashboardId: string): string {
  return returnKey(dashboardId);
}

/** Keeps a question for its dashboard to take, and says where; null when nowhere. */
export function returnQuestion(
  keep: KeptWork,
  dashboardId: string,
  returned: ReturnedQuestion,
): KeptIn | null {
  return keep.put(returnKey(dashboardId), returned);
}

/** The question built for a dashboard and not on it yet, read as any outside input is. */
export function peekReturnedQuestion(keep: KeptWork, dashboardId: string): ReturnedQuestion | null {
  return returnedQuestionSchema.safeParse(keep.get(returnKey(dashboardId))).data ?? null;
}

/** Forgets the question built for a dashboard: its card is drawn, or the person took it back. */
export function clearReturnedQuestion(keep: KeptWork, dashboardId: string): void {
  keep.remove(returnKey(dashboardId));
}

/**
 * One of the dashboard's own questions as its kept changes have it, for the
 * page that changes it (`holdStashedEdit`); null when they do not.
 */
export function stashedQuestion(
  keep: KeptWork,
  dashboardId: string,
  questionId: string,
): OwnedQuestion | null {
  const kept = readStashedEdit(keep, dashboardId);
  return kept?.draft.questions.find((question) => question.id === questionId) ?? null;
}

// Words a person may still be typing: the save checks them when it is asked for.
const words = z.string();
const [questionCardSchema, ...contentCardSchemas] = cardSchema.options;

/**
 * A draft as a tab keeps it. Both what was read and what was made of it
 * are held to the contract a dashboard is read under, not to what a save
 * takes: a dashboard saved under an older rule can be mended and carried
 * through a question's page, a reload, or a sign-in, and so can a name
 * still too long. The save checks what is sent.
 */
const keptDraftSchema = z.object({
  name: words,
  description: words.nullable(),
  parameters: z.array(parameterSchema.extend({ name: words })),
  tabs: z.array(tabSchema.extend({ name: words })),
  cards: z.array(
    z.discriminatedUnion("kind", [
      questionCardSchema.extend({
        overrides: cardOverridesSchema.extend({ title: words.nullable().optional() }),
      }),
      ...contentCardSchemas,
    ]),
  ),
  questions: z.array(ownedQuestionSchema),
  setAside: z
    .record(
      z.string(),
      parameterSchema
        .pick({ values: true, multiple: true })
        .extend({ list: parameterSchema.shape.values }),
    )
    .optional(),
  awaited: z
    .record(
      z.string(),
      z.object({
        is: z.object({ id: z.string(), via: z.array(z.string()).optional() }),
        cards: z.array(z.object({ id: z.string(), questionId: z.string() })),
      }),
    )
    .optional(),
  creatingIn: idSchema.optional(),
});

/** A draft as kept: the document being edited and each question card's question. */
function readDraft(json: unknown): DashboardDraft | null {
  return keptDraftSchema.safeParse(json).data ?? null;
}
