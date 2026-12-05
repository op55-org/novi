import type {
  CardInput,
  CardQuestion,
  Dashboard,
  DashboardDocument,
  Parameter,
  Tab,
} from "@novi/core";
import { sameExpr } from "@novi/query";

/**
 * The dashboard as the page edits it: the server's document, whose cards
 * also carry what the page knows of their questions (to draw them while
 * they are not saved yet). Saving sends the document without that.
 */

type QuestionInput = Extract<CardInput, { kind: "question" }>;

/** A question card: the document's card, and its question as the dashboard shows it. */
export type QuestionCard = Omit<QuestionInput, "overrides" | "wiring"> &
  Required<Pick<QuestionInput, "overrides" | "wiring">> & { question: CardQuestion };
export type TextCard = Extract<CardInput, { kind: "text" }>;
export type HeadingCard = Extract<CardInput, { kind: "heading" }>;
export type LinkCard = Extract<CardInput, { kind: "link" }>;
export type DraftCard = QuestionCard | TextCard | HeadingCard | LinkCard;

export interface DashboardDraft {
  name: string;
  description: string | null;
  parameters: Parameter[];
  tabs: Tab[];
  cards: DraftCard[];
}

/** The draft of a dashboard as the server sent it. */
export function draftOf(dashboard: Dashboard): DashboardDraft {
  return {
    name: dashboard.name,
    description: dashboard.description,
    parameters: dashboard.parameters,
    tabs: dashboard.tabs,
    cards: dashboard.cards.map(draftCard),
  };
}

function draftCard(card: Dashboard["cards"][number]): DraftCard {
  const box = { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
  switch (card.kind) {
    case "question":
      return {
        ...box,
        kind: "question",
        questionId: card.questionId,
        question: card.question,
        overrides: card.overrides,
        wiring: card.wiring,
      };
    case "text":
      return { ...box, kind: "text", text: card.text };
    case "heading":
      return { ...box, kind: "heading", text: card.text };
    case "link":
      return card.title === undefined
        ? { ...box, kind: "link", url: card.url }
        : { ...box, kind: "link", url: card.url, title: card.title };
  }
}

/** The document to save: the draft without what the page keeps of each question. */
export function documentOf(draft: DashboardDraft, revision: number): DashboardDocument {
  return {
    revision,
    name: draft.name,
    description: draft.description,
    parameters: draft.parameters,
    tabs: draft.tabs,
    cards: draft.cards.map((card): CardInput => {
      if (card.kind !== "question") return card;
      const { question: _question, overrides, wiring, ...rest } = card;
      const kept = Object.fromEntries(
        Object.entries(overrides).filter(([, value]) => value !== undefined && value !== null),
      );
      return {
        ...rest,
        ...(Object.keys(kept).length > 0 ? { overrides: kept } : {}),
        ...(wiring.length > 0 ? { wiring } : {}),
      };
    }),
  };
}

/** Whether two drafts would save the same document. */
export function sameDraft(a: DashboardDraft, b: DashboardDraft): boolean {
  return sameExpr(documentOf(a, 1), documentOf(b, 1));
}

/** The cards on a tab; every card when the dashboard has no tabs. */
export function cardsOn(draft: Pick<DashboardDraft, "cards" | "tabs">, tabId: string | null) {
  if (draft.tabs.length === 0) return draft.cards;
  return draft.cards.filter((card) => card.tabId === tabId);
}

/** The tab shown when none is chosen, or when the one chosen is gone: the first. */
export function currentTab(tabs: readonly Tab[], chosen: string | null | undefined): string | null {
  if (tabs.length === 0) return null;
  return tabs.find((tab) => tab.id === chosen)?.id ?? tabs[0]?.id ?? null;
}

/** A question card's title: the dashboard's own for it, or its question's name. */
export function cardTitle(card: QuestionCard): string | null {
  const own = card.overrides.title?.trim();
  if (own) return own;
  return card.question.available ? card.question.name : null;
}
