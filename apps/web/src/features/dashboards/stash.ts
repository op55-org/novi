import {
  cardOverridesSchema,
  cardQuestionSchema,
  cardWiringSchema,
  dashboardDocumentSchema,
} from "@novi/core";
import type { DashboardDraft } from "./document.ts";

/**
 * A dashboard being edited, kept in this browser tab while the person
 * builds a new question for it, so they come back to their changes with
 * the question placed. Kept for an hour at most, and read as any outside
 * input is: checked against the document's schemas.
 */
export interface StashedEdit {
  /** The revision the changes were made on. */
  revision: number;
  /** The dashboard as it was read, for putting the changes on a newer save. */
  base: DashboardDraft;
  draft: DashboardDraft;
  tabId: string | null;
  at: number;
}

const key = (dashboardId: string) => `novi.dashboard-edit.${dashboardId}`;
const HOUR = 60 * 60 * 1000;

export function stashEdit(dashboardId: string, edit: Omit<StashedEdit, "at">): void {
  try {
    sessionStorage.setItem(key(dashboardId), JSON.stringify({ ...edit, at: Date.now() }));
  } catch {
    // A browser that keeps nothing: the changes stay in the page that is left, and are asked about there.
  }
}

/** The changes kept for a dashboard; null when there are none, they are old, or they do not read as a draft. */
export function peekStashedEdit(dashboardId: string): StashedEdit | null {
  let text: string | null;
  try {
    text = sessionStorage.getItem(key(dashboardId));
  } catch {
    return null;
  }
  if (!text) return null;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const kept = json as Record<string, unknown>;
  if (typeof kept.revision !== "number" || typeof kept.at !== "number") return null;
  if (Date.now() - kept.at > HOUR) return null;
  if (kept.tabId !== null && typeof kept.tabId !== "string") return null;
  const base = readDraft(kept.base);
  const draft = readDraft(kept.draft);
  if (!base || !draft) return null;
  return { revision: kept.revision, at: kept.at, tabId: kept.tabId, base, draft };
}

/** Forgets the changes kept for a dashboard, once they are back in its page. */
export function clearStashedEdit(dashboardId: string): void {
  try {
    sessionStorage.removeItem(key(dashboardId));
  } catch {
    // Nothing was kept.
  }
}

/** A draft as kept: the document's schema for what is saved, and each question card's question. */
function readDraft(json: unknown): DashboardDraft | null {
  if (typeof json !== "object" || json === null) return null;
  const draft = json as DashboardDraft;
  if (!Array.isArray(draft.cards)) return null;
  const document = dashboardDocumentSchema.safeParse({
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
  return questions ? draft : null;
}
