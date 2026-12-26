import {
  type Dashboard,
  dashboardRoutes,
  type OwnedQuestion,
  routeUrl,
  type StructuredQuery,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import { refuse } from "../wire.ts";
import { DASHBOARD_ID, dashboard, id, questionCard, textCard } from "./fixtures.ts";
import { FakeDashboardApi, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * The API in memory copies a dashboard as the server does
 * (`apps/server/test/dashboard-copy.test.ts`, `dashboard-copy-left-out.test.ts`):
 * made of rows of its own, without what its copier may not see, and held to
 * the size a dashboard is saved at.
 */

const ORDERS = "0193b000-0000-7000-8000-0000000c0011";
const BUILT = "0193b000-0000-7000-8000-0000000c0012";
const TAB = "0193b000-0000-7000-8000-0000000c0013";
const FAR = "0193b000-0000-7000-8000-0000000c0014";

const owned = (own: string, name: string, on?: string): OwnedQuestion => ({
  id: own,
  name,
  description: null,
  query: {
    ...(QUESTIONS.orders.question.query as StructuredQuery),
    ...(on ? { source: { type: "question", questionId: on } } : {}),
  } as StructuredQuery,
  visualization: { type: "auto", settings: {} },
  revision: 4,
});

/** A tab with a question of the dashboard's own, one built on that, and a saved one. */
function shop(questions = [owned(ORDERS, "Orders here"), owned(BUILT, "By day", ORDERS)]) {
  const api = new FakeDashboardApi();
  const stored = questions.map((each) => ownedQuestion(each));
  for (const each of stored) api.questions.set(each.id, each);
  const saved = QUESTIONS.orders.question;
  api.board = dashboard({
    tabs: [{ id: TAB, name: "First" }],
    questions,
    cards: [...stored, saved].map((each, row) =>
      questionCard(
        shownOf(each),
        { x: 0, y: row * 4, w: 8, h: 4, tabId: TAB },
        { questionId: each.id },
      ),
    ),
  });
  return api;
}

async function copy(api: FakeDashboardApi, sent: { revision?: number; description?: string } = {}) {
  const answer = await api.fetch(routeUrl(dashboardRoutes.copy.path, { id: DASHBOARD_ID }), {
    method: "POST",
    body: JSON.stringify({
      name: "Again",
      collectionId: api.board.collectionId,
      revision: api.board.revision,
      ...sent,
    }),
  });
  return { status: answer.status, body: await answer.json() };
}
const made = async (api: FakeDashboardApi) => {
  const { status, body } = await copy(api);
  expect(status).toBe(200);
  return body as { dashboard: Dashboard; leftOut: number };
};

describe("a copy the dashboard's API in memory makes", () => {
  it("is of rows of its own, one built on another naming that one's copy", async () => {
    const api = shop();
    const { dashboard: copied, leftOut } = await made(api);
    expect(leftOut).toBe(0);
    const [orders, built] = copied.questions;
    if (!orders || !built) throw new Error("The copy has both of its own questions.");
    expect(built.query).toMatchObject({ source: { type: "question", questionId: orders.id } });
    expect(copied.questions.map((each) => each.revision)).toEqual([1, 1]);
    // Each card shows the row made for it, as the server reads it back.
    expect(copied.cards).toMatchObject([
      { questionId: orders.id, question: { name: "Orders here", revision: 1 } },
      { questionId: built.id, question: { name: "By day", revision: 1 } },
      { questionId: QUESTIONS.orders.question.id },
    ]);
    const [tab] = copied.tabs;
    expect(copied.cards.map((card) => card.tabId)).toEqual([tab?.id, tab?.id, tab?.id]);
    const before = [DASHBOARD_ID, TAB, ORDERS, BUILT, ...api.board.cards.map((card) => card.id)];
    const after = [copied, ...copied.tabs, ...copied.questions, ...copied.cards];
    expect(after.filter((each) => before.includes(each.id))).toEqual([]);
    expect(api.questions.get(built.id)).toMatchObject({ dashboardId: copied.id, revision: 1 });
  });

  it("leaves out what the person may not see, and what is built on another dashboard's", async () => {
    const api = shop([owned(ORDERS, "Orders here", FAR), owned(BUILT, "By day", ORDERS)]);
    api.questions.set(FAR, { ...ownedQuestion(owned(FAR, "Far")), dashboardId: id() });
    api.board = {
      ...api.board,
      cards: [
        ...api.board.cards,
        questionCard({ available: false }, { x: 0, y: 12, w: 8, h: 4 }, { title: "Pay" }),
      ],
    };
    const { dashboard: copied, leftOut } = await made(api);
    expect(leftOut).toBe(3);
    expect(copied.questions).toEqual([]);
    expect(copied.cards).toMatchObject([{ questionId: QUESTIONS.orders.question.id }]);
    expect(JSON.stringify(copied)).not.toContain("Pay");
  });

  it.each([
    ["This question is in the trash.", 0],
    ["The collection this question is in is in the trash.", 0],
    ["This question was saved by a newer version of Novi. Update Novi to open it.", 1],
  ])(
    "tells one in the trash, which they may see, from one no one can read: %s",
    async (message, out) => {
      const api = shop([]);
      const unavailable = questionCard(
        { available: false, message },
        { x: 0, y: 4, w: 8, h: 4, tabId: TAB },
        { questionId: FAR },
      );
      api.board = { ...api.board, cards: [unavailable] };
      const page = await api.fetch(routeUrl(dashboardRoutes.get.path, { id: DASHBOARD_ID }));
      expect((await page.json()).copyLeavesOut).toBe(out);
      const { dashboard: copied, leftOut } = await made(api);
      expect(leftOut).toBe(out);
      expect(copied.cards).toHaveLength(1 - out);
    },
  );

  it("is refused to someone who may not see the dashboard, whatever they send", async () => {
    const api = shop();
    const refused = refuse(404, "not-found", "There is no such dashboard.");
    api.refuseDashboard = refused;
    expect(await copy(api)).toEqual(refused);
    // Not even that it was saved since.
    expect(await copy(api, { revision: 9 })).toEqual(refused);
    expect(api.copies.size).toBe(0);
  });

  it("is refused when it is too large to be saved", async () => {
    const api = shop();
    const known = api.questions.size;
    const notes = Array.from({ length: 52 }, (_, row) =>
      textCard("a".repeat(20_000), { x: 0, y: 12 + row * 4, w: 6, h: 4, tabId: TAB }),
    );
    api.board = { ...api.board, cards: [...api.board.cards, ...notes] };
    const { status, body } = await copy(api, { description: "b".repeat(10_000) });
    expect(status).toBe(400);
    expect(body.error).toMatchObject({
      code: "invalid-request",
      message: expect.stringMatching(
        /^This copy is too large to save: .+ Give it a shorter description\.$/,
      ),
    });
    expect(api.copies.size).toBe(0);
    expect(api.questions.size).toBe(known);
  });
});
