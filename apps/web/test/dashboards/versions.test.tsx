import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, id, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, ownedQuestion, QUESTIONS, shownOf } from "./harness.tsx";

function shop(viewer = false) {
  const api = new FakeDashboardApi();
  const question = {
    id: id(),
    name: "First card",
    description: null,
    query: QUESTIONS.orders.question.query,
    visualization: { type: "auto", settings: {} },
    revision: 1,
  };
  const stored = ownedQuestion(question, 1);
  api.questions.set(question.id, { ...stored, archived: true, revision: 2 });
  const total = parameter("Total", "number", { id: "total", operator: "greater-than" });
  const wiring = [{ parameterId: total.id, target: columnTarget("total") }];
  api.past = dashboard({
    name: "First dashboard",
    parameters: [total],
    questions: [question],
    cards: [
      questionCard(
        shownOf(stored),
        { x: 0, y: 0, w: 12, h: 7 },
        { questionId: question.id, wiring },
      ),
    ],
  });
  api.board = dashboard({ revision: 2, actions: { ...api.board.actions, edit: !viewer } });
  openDashboard(api);
  const user = userEvent.setup();
  const click = async (name: string | RegExp) =>
    user.click(await screen.findByRole("button", { name }));
  async function history(editing = false) {
    await click(editing ? "Add" : "More");
    await user.click(await screen.findByRole("menuitem", { name: "History" }));
    await click(/Created/);
    return screen.findByRole("dialog", { name: "First dashboard" });
  }
  return { api, user, click, history, wiring, question };
}

describe("a past dashboard", () => {
  useBoxes(1200, 800);
  it("runs the old card and its wires as a draft, keeping exact filter values local to the preview", async () => {
    const { api, history, user, click, wiring, question } = shop();
    const past = await history();
    expect(await within(past).findByRole("region", { name: "First card" })).toBeDefined();
    expect(within(past).queryByRole("button", { name: "Edit" })).toBeNull();
    await waitFor(() =>
      expect(api.runs.at(-1)?.draft?.cards).toMatchObject([{ wiring, query: question.query }]),
    );
    await click(/^Total/);
    const exact = "9007199254740993";
    await user.type(await screen.findByRole("textbox", { name: "Total" }), exact);
    await click("Apply");
    await waitFor(() => expect(api.runs.at(-1)?.parameters).toEqual({ total: exact }));
    await click("Back to now");
    expect(api.saves).toEqual([]);
    expect(api.board.parameters).toEqual([]);
  });
  it("says when a card's answer was kept from before, and reads it again on Refresh", async () => {
    const { api, history, user } = shop();
    const answered = api.answerQuery;
    api.answerQuery = (query) => ({
      ...answered(query),
      computedAt: new Date(Date.now() - 3 * 60_000).toISOString(),
      fromCache: !api.runs.at(-1)?.fresh,
    });
    const card = await within(await history()).findByRole("region", { name: "First card" });
    const refresh = { name: "Computed 3 minutes ago. Refresh" };
    await user.click(await within(card).findByRole("button", refresh));
    await waitFor(() => expect(within(card).queryByRole("button", refresh)).toBeNull());
    expect(api.runs.at(-1)).toMatchObject({
      fresh: true,
      draft: { cards: [{ id: expect.any(String) }] },
    });
  });
  it("confirms replacing an edit and restores the missing card through a single save", async () => {
    const { api, history, user, click } = shop();
    await click("Edit");
    await user.type(await screen.findByRole("textbox", { name: "Name" }), " changed");
    await history(true);
    await click("Restore this version");
    await click("Discard and restore");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("heading", { level: 1, name: "First dashboard" })).toBeDefined();
    expect(api.saves).toHaveLength(1);
    expect(api.board.revision).toBe(3);
    expect(api.board.questions[0]?.name).toBe("First card");
  });
  it("shows the draft refusal to a viewer without offering restore", async () => {
    const { history, api } = shop(true);
    const past = await history();
    expect(
      await within(past).findByText(/You can see this dashboard but not change it/),
    ).toBeDefined();
    expect(within(past).queryByRole("button", { name: "Restore this version" })).toBeNull();
    expect(api.saves).toEqual([]);
  });
});
