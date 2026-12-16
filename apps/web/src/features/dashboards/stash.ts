import {
  cardOverridesSchema,
  cardQuestionSchema,
  cardWiringSchema,
  dashboardDocumentSchema,
  idSchema,
  type OwnedQuestion,
  ownedQuestionSchema,
  type QueryColumn,
  queryColumnSchema,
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
 * `KeptWork`). Kept for an hour at most while a question is built, and
 * until the person signs in again or chooses otherwise; read as any
 * outside input is: checked against the document's schemas.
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
  /** Where a dashboard with no saved revision will be made. Its draft id is the tab's key. */
  creatingIn?: string | undefined;
  at: number;
}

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
  const json = keep.get(key(dashboardId));
  if (typeof json !== "object" || json === null) return null;
  const kept = json as Record<string, unknown>;
  if (typeof kept.revision !== "number" || typeof kept.at !== "number") return null;
  const forSignIn = kept.forSignIn === true;
  const saving = kept.saving === "sent" || kept.saving === "asked" ? kept.saving : undefined;
  if (!forSignIn && saving === undefined && Date.now() - kept.at > HOUR) return null;
  if (kept.tabId !== null && typeof kept.tabId !== "string") return null;
  const base = readDraft(kept.base);
  const draft = readDraft(kept.draft);
  if (!base || !draft) return null;
  const creatingIn = kept.creatingIn;
  if (
    creatingIn !== undefined &&
    (!idSchema.safeParse(creatingIn).success ||
      kept.fromDraft !== dashboardId ||
      kept.revision !== 0)
  )
    return null;
  const fromDraft = kept.fromDraft;
  if (fromDraft !== undefined && !idSchema.safeParse(fromDraft).success) return null;
  return {
    revision: kept.revision,
    at: kept.at,
    tabId: kept.tabId,
    forSignIn,
    ...(saving ? { saving } : {}),
    ...(typeof creatingIn === "string" ? { creatingIn } : {}),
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

/** Forgets the changes kept for a dashboard, once they are back in its page. */
export function clearStashedEdit(keep: KeptWork, dashboardId: string): void {
  keep.remove(key(dashboardId));
}

/**
 * The dashboard's own question as the person left it on the question page,
 * for the dashboard's draft: one to add on a new card, or one of its own
 * changed. Nothing is saved until the dashboard is.
 */
export interface ReturnedQuestion {
  question: Omit<OwnedQuestion, "revision">;
  /** Its columns, as the question page described them, for drawing its card before it runs. */
  resultColumns: QueryColumn[];
}

/** A kept question, read as any outside input is; null when it does not read as one. */
function readReturned(json: unknown): (ReturnedQuestion & { at: number }) | null {
  if (typeof json !== "object" || json === null) return null;
  const kept = json as Record<string, unknown>;
  const question = ownedQuestionSchema.omit({ revision: true }).safeParse(kept.question);
  if (!question.success || typeof kept.at !== "number" || !Array.isArray(kept.resultColumns)) {
    return null;
  }
  const resultColumns: QueryColumn[] = [];
  for (const column of kept.resultColumns) {
    const read = queryColumnSchema.safeParse(column);
    if (!read.success) return null;
    resultColumns.push(read.data);
  }
  return { question: question.data, resultColumns, at: kept.at };
}

const returnKey = (dashboardId: string) => `dashboard-return.${dashboardId}`;

/** Keeps a question for its dashboard to take, and says where; null when nowhere. */
export function returnQuestion(
  keep: KeptWork,
  dashboardId: string,
  returned: ReturnedQuestion,
): KeptIn | null {
  return keep.put(returnKey(dashboardId), { ...returned, at: Date.now() });
}

/** The question kept for a dashboard until the editor has placed it. */
export function peekReturnedQuestion(
  keep: KeptWork,
  dashboardId: string,
  questionId: string,
): ReturnedQuestion | null {
  const read = readReturned(keep.get(returnKey(dashboardId), HOUR));
  if (!read || read.question.id !== questionId || Date.now() - read.at > HOUR) return null;
  return { question: read.question, resultColumns: read.resultColumns };
}

/** A confirmed question leaves the tab's storage only after placement or explicit discard. */
export function clearReturnedQuestion(
  keep: KeptWork,
  dashboardId: string,
  questionId: string,
): void {
  if (peekReturnedQuestion(keep, dashboardId, questionId)) keep.remove(returnKey(dashboardId));
}

/** One of the dashboard's own questions as its kept changes have it; null when they do not. */
export function stashedQuestion(
  keep: KeptWork,
  dashboardId: string,
  questionId: string,
): OwnedQuestion | null {
  const kept = peekStashedEdit(keep, dashboardId);
  return kept?.draft.questions.find((question) => question.id === questionId) ?? null;
}

// A first save can finish between clearing the name and typing its replacement.
// The name still has to be complete when the person next saves.
const editingDocument = dashboardDocumentSchema.extend({
  name: dashboardDocumentSchema.shape.name.or(z.string().max(255).trim().length(0)),
});

/** A draft as kept: the document being edited and each question card's question. */
function readDraft(json: unknown): DashboardDraft | null {
  if (typeof json !== "object" || json === null) return null;
  const draft = json as DashboardDraft;
  if (!Array.isArray(draft.cards)) return null;
  const document = editingDocument.safeParse({
    revision: 1,
    name: draft.name,
    description: draft.description,
    parameters: draft.parameters,
    tabs: draft.tabs,
    cards: draft.cards.map((card) => {
      if (typeof card !== "object" || card === null || card.kind !== "question") return card;
      const { question: _question, ...rest } = card;
      return rest;
    }),
    questions: draft.questions,
  });
  if (!document.success) return null;
  const questions = draft.cards.every(
    (card) =>
      card.kind !== "question" ||
      (cardQuestionSchema.safeParse(card.question).success &&
        cardOverridesSchema.safeParse(card.overrides).success &&
        Array.isArray(card.wiring) &&
        card.wiring.every((wire) => cardWiringSchema.safeParse(wire).success)),
  );
  return questions ? { ...draft, questions: document.data.questions ?? [] } : null;
}
