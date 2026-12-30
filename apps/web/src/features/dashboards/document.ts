import type {
  CardInput,
  CardQuestion,
  Dashboard,
  DashboardDocument,
  OwnedQuestion,
  Parameter,
  Query,
  Tab,
} from "@novi/core";
import { canDrill, sameExpr } from "@novi/query";

/**
 * The dashboard as the page edits it: the server's document, whose cards
 * also carry what the page knows of their questions (to draw them while
 * they are not saved yet), and the questions that belong to it, which its
 * save makes and changes. Saving sends the document without what the cards
 * carry.
 */

type QuestionInput = Extract<CardInput, { kind: "question" }>;

/** A question card: the document's card, and its question as the dashboard shows it. */
export type QuestionCard = Omit<QuestionInput, "overrides" | "wiring"> &
  Required<Pick<QuestionInput, "overrides" | "wiring">> & { question: CardQuestion };

/**
 * Whether a click on a card's answer can do anything: set a dashboard
 * filter wired to the card, or drill through its question, which the
 * query library says of a question's kind. A card that cannot takes no
 * click and shows no pointer.
 */
export function takesClicks(card: QuestionCard): boolean {
  return (
    card.wiring.length > 0 ||
    (card.question.available && canDrill({ type: card.question.queryType }))
  );
}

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
  /**
   * The dashboard's own questions the person may see, as this draft has
   * them. One no card shows is kept for Undo, and not saved: the save then
   * puts it in the trash.
   */
  questions: OwnedQuestion[];
  /**
   * What each filter was set to that it now does not use, by filter id: not
   * shown and not saved, and the filter's again once its comparison, or
   * where its choices come from, uses it (`changeFilter`). It is of this
   * draft, so undo, a reload and building a question keep it.
   */
  setAside?: Record<string, SetAside> | undefined;
  /**
   * The cards each filter's column was chosen for before their questions
   * were read, by filter id: each is wired as its question comes, or left
   * out where it cannot be read. It is of the draft the choice made, so
   * undoing the choice takes it back whole, and undoing a later edit does
   * not. Nothing is saved while one waits (`awaitedCards`).
   */
  awaited?: Record<string, Awaited> | undefined;
  /**
   * The collection the first save makes the dashboard in; absent for one
   * there is, which is moved rather than saved elsewhere. The first save
   * sends it with the name, so it changes, is undone and is kept as the
   * name is.
   */
  creatingIn?: string | undefined;
}

/** The settings of a filter that it may have no use for. */
export interface SetAside extends Pick<Parameter, "values" | "multiple"> {
  /** Its own list, while its choices come from elsewhere. Choosing a list has it again. */
  list?: Parameter["values"];
}

/** A column a filter was put on, and the cards still to be wired to it. */
export interface Awaited {
  /** What the column is, as `DashboardColumn.is` says it. */
  is: { id: string; via?: readonly string[] | undefined };
  cards: readonly { id: string; questionId: string }[];
}

/**
 * The cards of a draft that wait to be wired, each with the filter it is
 * for. One whose card or filter is gone, or whose card shows another
 * question by now, waits no more.
 */
export function awaitedCards(draft: DashboardDraft): { parameterId: string; card: QuestionCard }[] {
  return Object.entries(draft.awaited ?? {}).flatMap(([parameterId, { cards }]) => {
    if (!draft.parameters.some((parameter) => parameter.id === parameterId)) return [];
    return cards.flatMap(({ id, questionId }) => {
      const card = draft.cards.find((each) => each.id === id);
      return card?.kind === "question" && card.questionId === questionId && card.question.available
        ? [{ parameterId, card }]
        : [];
    });
  });
}

/** The document the editor starts from. A dashboard being made has no revision yet (zero locally). */
export type DashboardRead = Pick<
  Dashboard,
  Exclude<keyof DashboardDraft, "setAside" | "awaited" | "creatingIn"> | "revision"
>;

/** The draft of a dashboard as the server sent it: a dashboard, or an agent's draft of one. */
export function draftOf(
  dashboard: Pick<
    Dashboard,
    "name" | "description" | "parameters" | "tabs" | "cards" | "questions"
  >,
): DashboardDraft {
  return {
    name: dashboard.name,
    description: dashboard.description,
    parameters: dashboard.parameters,
    tabs: dashboard.tabs,
    cards: dashboard.cards.map(draftCard),
    questions: dashboard.questions,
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
  return { revision, ...newDocument(draft) };
}

/** What the first save sends, before there is a revision to check. */
export function newDocument(draft: DashboardDraft): Omit<DashboardDocument, "revision"> {
  const shown = new Set(
    draft.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
  );
  return {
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
    questions: draft.questions.filter((question) => shown.has(question.id)),
  };
}

/**
 * The queries of the dashboard's own questions that this draft changed or
 * made, by question id: their cards answer with the query itself until the
 * dashboard is saved. `saved` is the dashboard's own questions as last read.
 */
export function unsavedQueries(
  draft: Pick<DashboardDraft, "questions">,
  saved: readonly OwnedQuestion[],
): Map<string, Query> {
  const before = new Map(saved.map((question) => [question.id, question]));
  const changed = new Map<string, Query>();
  for (const question of draft.questions) {
    const was = before.get(question.id);
    if (!was || !sameExpr(was.query, question.query)) changed.set(question.id, question.query);
  }
  return changed;
}

/**
 * Whether `saved` is the dashboard as `read` has it, to what its cards say
 * of their questions.
 */
export function sameRead(saved: DashboardDraft, read: DashboardRead): boolean {
  return sameExpr(saved, draftOf(read));
}

/**
 * The questions `read` shows on cards otherwise than `saved` does, by
 * question id: a card of the same id showing the same question, read anew.
 */
export function questionsRead(
  saved: DashboardDraft,
  read: DashboardRead,
): Map<string, CardQuestion> {
  const before = new Map(saved.cards.map((card) => [card.id, card]));
  const changed = new Map<string, CardQuestion>();
  for (const card of read.cards) {
    if (card.kind !== "question") continue;
    const was = before.get(card.id);
    if (was?.kind !== "question" || was.questionId !== card.questionId) continue;
    if (!sameExpr(was.question, card.question)) changed.set(card.questionId, card.question);
  }
  return changed;
}

/** Whether two drafts would save the same document, with the same cards still to be wired. */
export function sameDraft(a: DashboardDraft, b: DashboardDraft): boolean {
  const waits = (draft: DashboardDraft) =>
    awaitedCards(draft).map(({ parameterId, card }) => [parameterId, card.id]);
  return sameExpr(documentOf(a, 1), documentOf(b, 1)) && sameExpr(waits(a), waits(b));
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
