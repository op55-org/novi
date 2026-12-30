import type { CardWiring, NativeQuery } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, question, shownOf } from "./harness.tsx";

/**
 * A card whose SQL needs a value it has not got: it says which, in the
 * words of what the person can do about it, and is not asked for. Beside
 * it a card that needs none is.
 */

const NEEDS = "0193b000-0000-7000-8000-00000000f001";
const CARD = "0193b000-0000-7000-8000-00000000f002";
const sql: NativeQuery = {
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: DATASOURCE,
  text: "SELECT count(*) AS n FROM orders WHERE status = {{order_status}}",
  tags: [{ name: "order_status", kind: "value", type: "text" }],
};
const status = parameter("State", "text", { id: "status" });
const wired: CardWiring[] = [
  { parameterId: status.id, target: { type: "tag", name: "order_status" } },
];

function shop({ wiring = [], edit = true }: { wiring?: CardWiring[]; edit?: boolean }) {
  const api = new FakeDashboardApi();
  const stored = question(NEEDS, "Of a status", sql);
  api.questions.set(NEEDS, stored);
  api.answer = () => QUESTIONS.orders.answer(5);
  const board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(stored),
        { x: 0, y: 0, w: 12, h: 4 },
        { id: CARD, questionId: NEEDS, wiring },
      ),
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 12, y: 0, w: 12, h: 4 },
        { questionId: QUESTIONS.orders.question.id },
      ),
    ],
  });
  api.board = edit ? board : { ...board, actions: { ...board.actions, edit: false } };
  return api;
}
const card = () => screen.findByRole("region", { name: "Of a status" });

describe("a card whose SQL has no value for what it needs", () => {
  useBoxes(1200, 800);

  it.each([
    ["to whoever may edit the dashboard, the variable", true, "Order status needs a value", true],
    ["to others, only that", false, "This question needs a value nobody set here", false],
  ])("names %s, where no filter gives it", async (_, edit, says, how) => {
    const api = shop({ edit });
    openDashboard(api);
    const shown = within(await card());
    expect(await shown.findByRole("heading", { name: says })).toBeDefined();
    expect(shown.queryByText(/Connect a filter/) !== null).toBe(how);
    expect(shown.queryByRole("alert")).toBeNull();
    expect(shown.queryByRole("button", { name: /Retry|Choose/ })).toBeNull();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(api.runs[0]?.cardIds).not.toContain(CARD);
  });

  it("names an optional filter that gives it, and is run once that has one", async () => {
    const api = shop({ wiring: wired, edit: false });
    openDashboard(api);
    const user = userEvent.setup();
    const shown = within(await card());
    expect(await shown.findByRole("heading", { name: "State needs a value" })).toBeDefined();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(api.runs[0]?.cardIds).not.toContain(CARD);
    await user.click(shown.getByRole("button", { name: "Choose a value" }));
    const control = within(await screen.findByRole("dialog", { name: "State" }));
    await user.type(control.getByRole("combobox"), "paid{Enter}");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(api.runs[1]).toMatchObject({ cardIds: [CARD], parameters: { status: "paid" } });
    await waitFor(() => expect(shown.queryByRole("heading", { name: /needs a/ })).toBeNull());
  });
});
