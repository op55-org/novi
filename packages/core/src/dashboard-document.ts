import { type CardWiring, type DashboardDocument, MAX_DASHBOARD_BYTES } from "./api/dashboards.ts";
import type { DashboardDraftRun } from "./api/runs.ts";
import { checkQuestionSize, documentBytes, kilobytes } from "./document-size.ts";
import { NoviError } from "./errors.ts";
import { type Parameter, targetKey } from "./query.ts";

const invalid = (message: string) => new NoviError("invalid-request", message);

/**
 * Checks what the whole document must satisfy on its own, before a save
 * judges the changes or a preview runs even one card. Each supplied query
 * has its own size limit, separate from the cards, tabs and filters.
 */
export function checkDashboardDocument(document: DashboardDocument | DashboardDraftRun): void {
  if ("tabs" in document) {
    checkLayout(document);
  } else {
    checkDashboardBytes({
      parameters: document.parameters,
      cards: document.cards.map(({ query: _query, ...card }) => card),
    });
    for (const card of document.cards) {
      if (card.query !== undefined) checkQuestionSize(null, { query: card.query });
    }
    checkCardIds(document.cards);
  }
  const parameterIds = checkFilters(document.parameters);
  const wirings = document.cards.map((card) => ("wiring" in card ? (card.wiring ?? []) : []));
  checkDashboardWires(parameterIds, wirings);
  checkRepeatedWires(wirings);
  if ("tabs" in document) checkOwnedQuestions(document);
}

function checkLayout(document: DashboardDocument) {
  const { questions: _questions, ...own } = document;
  checkDashboardBytes(own);
  const tabIds = new Set(document.tabs.map((tab) => tab.id));
  if (tabIds.size !== document.tabs.length) throw invalid("Two tabs have the same id.");
  const cardIds = checkCardIds(document.cards);
  for (const id of cardIds) if (tabIds.has(id)) throw invalid("A card and a tab have the same id.");
  for (const card of document.cards) {
    if (card.x + card.w > 24) throw invalid("A card reaches past the 24th column.");
    if (
      document.tabs.length === 0
        ? card.tabId !== null
        : card.tabId === null || !tabIds.has(card.tabId)
    ) {
      throw invalid(
        document.tabs.length === 0
          ? "A card names a tab, but the dashboard has none."
          : "Every card must be on one of the dashboard's tabs.",
      );
    }
  }
}

function checkOwnedQuestions(document: DashboardDocument) {
  const listed = document.questions ?? [];
  const shown = new Set(
    document.cards.flatMap((card) => (card.kind === "question" ? [card.questionId] : [])),
  );
  const ids = new Set(listed.map((question) => question.id));
  if (ids.size !== listed.length)
    throw invalid("Two of the dashboard's questions have the same id.");
  for (const question of listed) {
    if (!shown.has(question.id)) {
      throw invalid(
        `The question “${question.name}” belongs to the dashboard but no card shows it.`,
      );
    }
  }

  for (const input of listed)
    checkQuestionSize(input.name, { query: input.query, visualization: input.visualization });
}

/**
 * Refuses a dashboard whose own parts (its cards, tabs, and filters: the
 * questions of its own are held to their own bound) take more than
 * `MAX_DASHBOARD_BYTES` as JSON, in the words `refusal` gives for the size
 * it takes and the most it may.
 */
function checkDashboardBytes(
  own: unknown,
  refusal = (takes: string, most: string) =>
    `This dashboard is too large to save: its cards, tabs, and filters take ${takes}, and a dashboard can take up to ${most}. Split it, or remove some cards.`,
): void {
  const bytes = documentBytes(own);
  if (bytes <= MAX_DASHBOARD_BYTES) return;
  throw invalid(refusal(kilobytes(bytes), kilobytes(MAX_DASHBOARD_BYTES)));
}

/**
 * Refuses a copy of a dashboard that takes more than a dashboard may be
 * saved at: whoever has it could not save it, however little they changed.
 * `copy` is what a save of it as it is made would send, without its own
 * questions. Its cards are those of a dashboard that was saved, so what
 * makes it too large is what was chosen for it, and that is asked for.
 */
export function checkCopySize(copy: Omit<DashboardDocument, "questions">): void {
  checkDashboardBytes(
    copy,
    (takes, most) =>
      `This copy is too large to save: it takes ${takes}, and a dashboard can take up to ${most}. ${
        copy.description
          ? "Give it a shorter description."
          : "Take some cards off the dashboard, then copy it."
      }`,
  );
}

/** Returns the card ids, refusing any duplicate. */
function checkCardIds(cards: readonly { id: string }[]): Set<string> {
  const ids = new Set(cards.map((card) => card.id));
  if (ids.size !== cards.length) {
    throw new NoviError("invalid-request", "Two cards have the same id.");
  }
  return ids;
}

/** Refuses filters that share an id or a name in the address. */
function checkFilters(parameters: readonly Parameter[]): Set<string> {
  const ids = new Set(parameters.map((parameter) => parameter.id));
  if (ids.size !== parameters.length) throw invalid("Two filters have the same id.");
  const slugs = new Set(parameters.map((parameter) => parameter.slug));
  if (slugs.size !== parameters.length)
    throw invalid("Two filters have the same name in the address.");
  return ids;
}

/**
 * Refuses a card wired to one filter twice at the same target (`targetKey`:
 * the same tag, or the same column at the same step); one filter on two
 * targets of a card stays. Held to what a save or a draft sends, so
 * wiring stored before, on a card the sender may not see, refuses nobody.
 */
function checkRepeatedWires(wirings: readonly (readonly CardWiring[])[]): void {
  for (const wiring of wirings) {
    const seen = new Set(
      wiring.map((wire) => JSON.stringify([wire.parameterId, targetKey(wire.target)])),
    );
    if (seen.size !== wiring.length) {
      throw new NoviError(
        "invalid-request",
        "A card is wired to the same filter twice in the same place.",
      );
    }
  }
}

/** Refuses wiring to a filter the dashboard does not have. */
export function checkDashboardWires(
  parameterIds: ReadonlySet<string>,
  wirings: readonly (readonly CardWiring[])[],
): void {
  for (const wiring of wirings) {
    for (const wire of wiring) {
      if (!parameterIds.has(wire.parameterId)) {
        throw new NoviError(
          "invalid-request",
          "A card is wired to a filter the dashboard does not have.",
        );
      }
    }
  }
}
