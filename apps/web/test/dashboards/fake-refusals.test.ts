import { type RunEvent, routeUrl } from "@novi/core";
import { type RefusalPlace, refusedDashboardRequests } from "@novi/core/fixtures";
import { describe, expect, it } from "vitest";
import { columnTarget, DASHBOARD_ID, dashboard, id, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * The API in memory refuses what the server refuses, in the same words: the
 * same requests are sent to the server's routes in
 * `apps/server/test/dashboard-refusals.test.ts`.
 */

const { question } = QUESTIONS.orders;
const filter = { id: "status", name: "Status", slug: "status", type: "text" } as const;
const wire = { parameterId: filter.id, target: columnTarget("status") };
const place: RefusalPlace = {
  collectionId: dashboard().collectionId,
  trashedId: id(),
  dashboard: { id: DASHBOARD_ID, name: "Wired", cardId: id() },
  question: { id: question.id, query: question.query },
  filter,
  wire,
  elsewhereId: id(),
};

function shop() {
  const api = new FakeDashboardApi();
  const [shared] = api.collections;
  if (!shared) throw new Error("The shop has a collection.");
  api.collections.push({ ...shared, id: place.trashedId, name: "Old" });
  api.trashed.add(place.trashedId);
  api.board = dashboard({
    name: place.dashboard.name,
    parameters: [filter],
    cards: [
      questionCard(
        shownOf(question),
        { x: 0, y: 0, w: 8, h: 4 },
        { id: place.dashboard.cardId, questionId: question.id, wiring: [wire] },
      ),
    ],
  });
  const owned = {
    id: place.elsewhereId,
    name: "Its own",
    description: null,
    query: question.query,
    visualization: question.visualization,
  };
  api.questions.set(owned.id, { ...ownedQuestion(owned), dashboardId: id() });
  return api;
}

describe("the dashboard's API in memory refuses", () => {
  it.each(refusedDashboardRequests(place))(
    "$name",
    async ({ who, route, params, body, status, cardId, error }) => {
      const api = shop();
      // The viewer may change the dashboard, wire nothing on it anew, and not see the collection.
      if (who === "viewer") {
        api.unwirable.add(filter.id);
        api.collections = api.collections.filter((each) => each.id !== place.collectionId);
      }
      if (who !== "editor") {
        const canQuery = who === "builder";
        const access = { sourceLevel: canQuery ? "query" : "view", canQuery } as const;
        api.datasource = { ...api.datasource, access: { ...access, canWriteNative: false } };
      }
      const before = api.board;
      const answer = await api.fetch(routeUrl(route.path, params), {
        method: route.method,
        body: JSON.stringify(body),
      });
      expect(answer.status).toBe(status);
      if (status === 200) {
        const events = (await answer.text())
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as RunEvent);
        expect(events).toContainEqual({ type: "error", key: cardId, error });
        expect(events.some((event) => event.type === "result")).toBe(false);
      } else expect(await answer.json()).toEqual({ error });
      expect(api.board).toEqual(before);
    },
  );
});
