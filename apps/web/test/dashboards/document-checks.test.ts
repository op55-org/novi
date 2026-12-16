import { expect, it } from "vitest";
import { columnTarget, DASHBOARD_ID, dashboard, id, parameter, textCard } from "./fixtures.ts";
import { FakeDashboardApi, QUESTIONS } from "./harness.tsx";

const collectionId = dashboard().collectionId;
const duplicate = "Two cards have the same id.";
for (const fresh of [true, false]) {
  it(`refuses duplicate cards before storing a ${fresh ? "new" : "saved"} dashboard`, async () => {
    const api = new FakeDashboardApi();
    const before = api.board;
    const card = textCard("Hours", { x: 0, y: 0, w: 8, h: 4 });
    const body = {
      ...(fresh ? { collectionId } : { revision: before.revision }),
      name: "Shop",
      description: null,
      parameters: [],
      tabs: [],
      cards: [card, { ...card, y: 4 }],
    };
    const response = await api.fetch(
      fresh ? "/api/v1/dashboards" : `/api/v1/dashboards/${DASHBOARD_ID}`,
      { method: fresh ? "POST" : "PUT", body: JSON.stringify(body) },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid-request", message: duplicate },
    });
    expect(api.board).toEqual(before);
  });
  it.each(["duplicate card", "missing filter", "repeated wire"])(
    `${fresh ? "new" : "saved"} dashboard refuses a %s across the whole preview before running a card`,
    async (problem) => {
      const api = new FakeDashboardApi();
      const filter = parameter("Status", "text");
      const wire = { parameterId: filter.id, target: columnTarget("status") };
      const card = {
        id: id(),
        questionId: QUESTIONS.orders.question.id,
        query: QUESTIONS.orders.question.query,
        wiring: [],
      };
      const cards =
        problem === "duplicate card"
          ? [card, card]
          : [
              card,
              { ...card, id: id(), wiring: problem === "missing filter" ? [wire] : [wire, wire] },
            ];
      const body = {
        cardIds: [card.id],
        draft: { parameters: problem === "missing filter" ? [] : [filter], cards },
      };
      const response = await api.fetch(
        fresh
          ? `/api/v1/collections/${collectionId}/dashboard-run`
          : `/api/v1/dashboards/${DASHBOARD_ID}/run`,
        { method: "POST", body: JSON.stringify(body) },
      );
      expect(response.status).toBe(200);
      const events = (await response.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; key?: string });
      const message =
        problem === "duplicate card"
          ? duplicate
          : problem === "missing filter"
            ? "A card is wired to a filter the dashboard does not have."
            : "A card is wired to the same filter twice in the same place.";
      expect(events.filter((event) => event.type === "error")).toEqual([
        { type: "error", error: { code: "invalid-request", message } },
      ]);
      expect(events.some((event) => event.type === "result")).toBe(false);
      expect(api.queryRuns).toHaveLength(0);
    },
  );
}
