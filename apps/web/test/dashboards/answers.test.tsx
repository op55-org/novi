import type { Card, ParameterValues } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, question, shownOf } from "./harness.tsx";

/**
 * The answer a card shows is the answer to the card as it is now: after a
 * save that rewired a filter, changed a filter's condition, or replaced
 * the card's question, the card is asked again, whatever the filters'
 * values are.
 */

const ORDERS_CARD = "0193b000-0000-7000-8000-0000000e0001";
const LARGE_CARD = "0193b000-0000-7000-8000-0000000e0002";
const status = parameter("Status", "text", { id: "status" });
/** Another question of orders, on the dashboard too. */
const large = question(
  "0193b000-0000-7000-8000-00000000a0e1",
  "Large orders",
  QUESTIONS.orders.question.query,
);

/** Orders and Large orders, both wired to Status; an answer says what it was asked with. */
function shop() {
  const api = new FakeDashboardApi();
  api.questions.set(large.id, large);
  const wired = { wiring: [{ parameterId: status.id, target: columnTarget("status") }] };
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 8, h: 4 },
        { id: ORDERS_CARD, questionId: QUESTIONS.orders.question.id, ...wired },
      ),
      questionCard(
        shownOf(large),
        { x: 8, y: 0, w: 8, h: 4 },
        { id: LARGE_CARD, questionId: large.id, ...wired },
      ),
    ],
  });
  const plain = api.answer;
  api.answer = (
    questionId,
    values: ParameterValues,
    card?: Extract<Card, { kind: "question" }>,
    filters = api.board.parameters,
  ) => {
    if (questionId === large.id) return QUESTIONS.orders.answer(card ? 75 : 76);
    if (questionId !== QUESTIONS.orders.question.id) return plain(questionId, values);
    const wire = card?.wiring.find((each) => each.parameterId === status.id);
    const filter = filters.find((each) => each.id === status.id);
    if (!wire || values[status.id] === undefined) return QUESTIONS.orders.answer(100);
    const column = wire.target.type === "column" ? wire.target.column.name : "";
    if (column !== "status") return QUESTIONS.orders.answer(7);
    return QUESTIONS.orders.answer((filter?.operator ?? "equals") === "equals" ? 40 : 60);
  };
  return api;
}

async function editing(api: FakeDashboardApi) {
  openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid`);
  const card = await screen.findByRole("region", { name: "Orders" });
  await waitFor(() => expect(within(card).getByText("40")).toBeDefined());
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  return user;
}

async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Save" }));
  await screen.findByRole("button", { name: "Edit" });
}

/** The filter's settings, opened from its button in the bar. */
async function settings(user: ReturnType<typeof userEvent.setup>) {
  const bar = screen.getByRole("group", { name: "Filters" });
  await user.click(within(bar).getByRole("button", { name: /^Status/ }));
  return screen.findByRole("dialog", { name: "Status" });
}

describe("a card's answer after a save", () => {
  useBoxes(1200, 800);

  it("is asked again when a filter is wired to another column", async () => {
    const api = shop();
    const user = await editing(api);
    const drawer = await settings(user);
    const orders = within(drawer).getByRole("combobox", { name: "Orders" });
    await waitFor(() => expect(orders.hasAttribute("data-disabled")).toBe(false));
    await user.click(orders);
    await user.click(await screen.findByRole("option", { name: /Country/ }));
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await save(user);

    const card = screen.getByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(card).getByText("7")).toBeDefined());
  });

  it("is asked again when a filter's condition changes", async () => {
    const api = shop();
    const user = await editing(api);
    const drawer = await settings(user);
    await user.click(within(drawer).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "Is not" }));
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await save(user);

    const card = screen.getByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(card).getByText("60")).toBeDefined());
  });

  it("is the new question's when the question is replaced, though its answer came late", async () => {
    const api = shop();
    const user = await editing(api);
    // The replacing question's answer is slow to come.
    api.runsGate.close();
    const card = screen.getByRole("region", { name: "Orders" });
    await user.click(within(card).getByRole("button", { name: "Options for Orders" }));
    await user.click(await screen.findByRole("menuitem", { name: "Replace question" }));
    const picker = await screen.findByRole("dialog", { name: "Replace question" });
    await user.type(within(picker).getByRole("combobox", { name: "Search questions" }), "Large");
    await user.click(await within(picker).findByRole("option", { name: /Large orders/ }));
    await waitFor(() =>
      expect(screen.getAllByRole("region", { name: "Large orders" })).toHaveLength(2),
    );
    await save(user);
    // The card kept its filter: it is Large orders, wired to Status, run as the dashboard's.
    expect(api.saves.at(-1)?.cards.find((each) => each.id === ORDERS_CARD)).toMatchObject({
      questionId: large.id,
      wiring: [{ parameterId: status.id }],
    });
    api.runsGate.release();

    const replaced = document.querySelector<HTMLElement>(`[data-card-id="${ORDERS_CARD}"]`);
    if (!replaced) throw new Error("The card is not on the page.");
    await waitFor(() => expect(within(replaced).getByText("75")).toBeDefined());
  });
});

describe("a card answered for another revision of its question", () => {
  useBoxes(1200, 800);

  it("is out of date until the dashboard and the question are read again, then runs for it", async () => {
    const api = new FakeDashboardApi();
    const saved = QUESTIONS.orders.question;
    api.board = dashboard({
      cards: [
        questionCard(
          shownOf(saved),
          { x: 0, y: 0, w: 6, h: 4 },
          { id: ORDERS_CARD, questionId: saved.id },
        ),
      ],
    });
    api.answer = () => QUESTIONS.orders.answer(5);
    // Someone changes the question after the page read the dashboard, before the card's answer.
    api.runsGate.close();
    openDashboard(api);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    const changed = { ...saved, revision: 2, name: "Orders, all of them" };
    api.questions.set(saved.id, changed);
    api.board = dashboard({
      cards: [
        questionCard(
          shownOf(changed),
          { x: 0, y: 0, w: 6, h: 4 },
          { id: ORDERS_CARD, questionId: saved.id },
        ),
      ],
    });
    api.runsGate.release();
    // The run for the revision read again is slow to come.
    api.runsGate.close();

    const card = await screen.findByRole("region", { name: "Orders" });
    await waitFor(() => expect(within(card).getByText("5")).toBeDefined());
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(api.callsTo("GET", new RegExp(`/questions/${saved.id}$`)).length).toBeGreaterThan(0);
    // Read again, the card is called as the question now is.
    const renamed = await screen.findByRole("region", { name: "Orders, all of them" });

    api.answer = () => QUESTIONS.orders.answer(6);
    api.runsGate.release();
    await waitFor(() => expect(within(renamed).getByText("6")).toBeDefined());
    expect(renamed.querySelector("[data-stale]")).toBeNull();
  });
});
