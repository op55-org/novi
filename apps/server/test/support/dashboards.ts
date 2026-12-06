import {
  AUTO_VISUALIZATION,
  type CardInput,
  type CardWiring,
  type Dashboard,
  type DashboardDocument,
  dashboardRoutes,
  newId,
  type OwnedQuestion,
  type Query,
} from "@novi/core";
import type { TestClient } from "./server.ts";

/** A dashboard as its editor sends it back: the document it read, cards without their questions. */
export function documentOf(dashboard: Dashboard): DashboardDocument {
  return {
    revision: dashboard.revision,
    name: dashboard.name,
    description: dashboard.description,
    parameters: dashboard.parameters,
    tabs: dashboard.tabs,
    cards: dashboard.cards.map((card): CardInput => {
      const box = { id: card.id, tabId: card.tabId, x: card.x, y: card.y, w: card.w, h: card.h };
      if (card.kind === "question") {
        return {
          ...box,
          kind: "question",
          questionId: card.questionId,
          overrides: card.overrides,
          wiring: card.wiring,
        };
      }
      if (card.kind === "link") {
        return card.title === undefined
          ? { ...box, kind: "link", url: card.url }
          : { ...box, kind: "link", url: card.url, title: card.title };
      }
      return { ...box, kind: card.kind, text: card.text };
    }),
    questions: dashboard.questions,
  };
}

/**
 * Makes a question that belongs to a dashboard as its editor does: a new
 * card showing it, and the question in the dashboard's document, in one
 * save. Answers with the question's and the card's ids and the dashboard
 * as saved.
 */
export async function addOwnedQuestion(
  client: TestClient,
  dashboardId: string,
  input: { name: string; query: Query; wiring?: CardWiring[] },
): Promise<{ id: string; cardId: string; dashboard: Dashboard }> {
  const read = await client.ok(dashboardRoutes.get, { params: { id: dashboardId } });
  const id = newId();
  const cardId = newId();
  const document = documentOf(read);
  const question: OwnedQuestion = {
    id,
    name: input.name,
    description: null,
    query: input.query,
    visualization: AUTO_VISUALIZATION,
  };
  const bottom = read.cards.reduce((most, card) => Math.max(most, card.y + card.h), 0);
  const dashboard = await client.ok(dashboardRoutes.save, {
    params: { id: dashboardId },
    body: {
      ...document,
      cards: [
        ...document.cards,
        {
          id: cardId,
          tabId: read.tabs[0]?.id ?? null,
          kind: "question",
          questionId: id,
          x: 0,
          y: bottom,
          w: 6,
          h: 4,
          ...(input.wiring ? { wiring: input.wiring } : {}),
        },
      ],
      questions: [...(document.questions ?? []), question],
    },
  });
  return { id, cardId, dashboard };
}
