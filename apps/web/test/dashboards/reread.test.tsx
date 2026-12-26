import { dashboardRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { refuse } from "../admin/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, question, shownOf } from "./harness.tsx";

/**
 * What a card says of its question (its name, its chart, its columns) and
 * the request that answers it come from one reading of that question, and
 * move together. Someone changing the question reaches a viewing page as a
 * whole when it reads the dashboard again; it reaches a page with unsaved
 * changes without replacing them: what the person changed stays theirs,
 * and a card they did not touch follows.
 */

const CARD = "0193b000-0000-7000-8000-0000000f0001";
const OTHER_CARD = "0193b000-0000-7000-8000-0000000f0002";
const before = question(
  "0193b000-0000-7000-8000-00000000af01",
  "Before revision",
  QUESTIONS.orders.question.query,
);
const after = { ...before, name: "After revision", revision: 2 };

/** A dashboard of one card, "Before revision", which answers 111; at revision 2 it answers 222. */
function shop() {
  const api = new FakeDashboardApi();
  api.questions.set(before.id, before);
  api.board = dashboard({
    cards: [
      questionCard(
        shownOf(before),
        { x: 0, y: 0, w: 8, h: 4 },
        { id: CARD, questionId: before.id },
      ),
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 8, y: 0, w: 8, h: 4 },
        { id: OTHER_CARD, questionId: QUESTIONS.orders.question.id },
      ),
    ],
  });
  api.answer = (questionId) =>
    QUESTIONS.orders.answer(
      questionId === before.id ? (api.questions.get(questionId)?.revision === 2 ? 222 : 111) : 7,
    );
  return api;
}

/** Someone saves the question as "After revision": the server's dashboard now shows it so. */
function someoneChangesIt(api: FakeDashboardApi) {
  api.questions.set(after.id, after);
  api.board = {
    ...api.board,
    cards: api.board.cards.map((card) =>
      card.kind === "question" && card.questionId === after.id
        ? { ...card, question: shownOf(after) }
        : card,
    ),
  };
}

/**
 * Every title and answer the card shows together from now on, and whether
 * the answer was marked as not the answer to the card as it is (busy with
 * the run that replaces it, or out of date).
 */
function watchCard() {
  const seen = new Set<string>();
  const look = () => {
    const card = document.querySelector(`[data-card-id="${CARD}"] .dash-card`);
    const title = card?.querySelector(".dash-card__title")?.textContent ?? "";
    const value = card?.querySelector(".viz")?.textContent ?? "";
    const answer = value.includes("222") ? "222" : value.includes("111") ? "111" : null;
    const marked =
      card?.querySelector("[data-stale]") !== null ||
      card?.querySelector(".viz[aria-busy=true]") !== null;
    if (answer) seen.add(`${title} / ${answer}${marked ? " (marked)" : ""}`);
  };
  look();
  const observer = new MutationObserver(look);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  });
  return {
    /** What was seen, once the watching stops. */
    stop: () => {
      look();
      observer.disconnect();
      return [...seen];
    },
  };
}

/** No answer under a title it does not answer, unless marked so. */
function expectAnswersUnderTheirTitles(seen: string[]) {
  expect(seen).toContain("Before revision / 111");
  expect(seen).toContain("After revision / 222");
  const unmarked = seen.filter((entry) => !entry.endsWith("(marked)"));
  expect(unmarked.sort()).toEqual(["After revision / 222", "Before revision / 111"]);
  expect(seen.filter((entry) => entry.startsWith("Before revision / 222"))).toEqual([]);
}

const cardNamed = (name: string) => screen.findByRole("region", { name });

describe("a card whose question someone changed, read again in the background", () => {
  useBoxes(1200, 800);

  it("shows the new answer under the new title, together; until the read, the old with the old", async () => {
    const api = shop();
    const tab = openDashboard(api);
    const card = await cardNamed("Before revision");
    await waitFor(() => expect(within(card).getByText("111")).toBeDefined());
    const watched = watchCard();

    someoneChangesIt(api);
    api.readsGate.close();
    void tab.queryClient.invalidateQueries({
      queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
    });
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`/dashboards/${DASHBOARD_ID}$`))).toHaveLength(2),
    );
    // Held: the page has read nothing new, and shows what it read before.
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(within(await cardNamed("Before revision")).getByText("111")).toBeDefined();

    api.readsGate.release();
    const renamed = await cardNamed("After revision");
    await waitFor(() => expect(within(renamed).getByText("222")).toBeDefined());
    expectAnswersUnderTheirTitles(watched.stop());
  });

  it("while editing: a card the person did not touch follows, and their changes stay", async () => {
    const api = shop();
    const tab = openDashboard(api);
    const user = userEvent.setup();
    const card = await cardNamed("Before revision");
    await waitFor(() => expect(within(card).getByText("111")).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Edit" }));
    // The person renames the dashboard, and the other card.
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Shop, weekly");
    await user.click(
      within(await cardNamed("Orders")).getByRole("button", { name: "Options for Orders" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Change title" }));
    const dialog = await screen.findByRole("dialog", { name: "Change title" });
    await user.type(within(dialog).getByRole("textbox", { name: "Title" }), "All orders{Enter}");
    await cardNamed("All orders");
    const watched = watchCard();

    someoneChangesIt(api);
    api.readsGate.close();
    void tab.queryClient.invalidateQueries({
      queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
    });
    await waitFor(() =>
      expect(api.callsTo("GET", new RegExp(`/dashboards/${DASHBOARD_ID}$`))).toHaveLength(2),
    );
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(within(await cardNamed("Before revision")).getByText("111")).toBeDefined();

    api.readsGate.release();
    const renamed = await cardNamed("After revision");
    await waitFor(() => expect(within(renamed).getByText("222")).toBeDefined());
    expectAnswersUnderTheirTitles(watched.stop());
    // What the person changed is still theirs, and saves at the revision they started from.
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveProperty("value", "Shop, weekly");
    expect(await cardNamed("All orders")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]).toMatchObject({ revision: 1, name: "Shop, weekly" });
    expect(
      api.saves[0]?.cards.find((each) => each.id === OTHER_CARD && each.kind === "question"),
    ).toMatchObject({ overrides: { title: "All orders" } });
  });
});

describe("a reading in the background that fails", () => {
  useBoxes(1200, 800);
  const BEHIND = "Novi could not read this page again.";
  const restarting = () => refuse(503, "unavailable", "Novi's server is restarting. Try again.");
  const readAgain = (tab: ReturnType<typeof openDashboard>) =>
    act(() =>
      tab.queryClient.refetchQueries({
        queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
      }),
    );

  it("leaves the dashboard and what is being changed, which saves over the revision it began on", async () => {
    const api = shop();
    const tab = openDashboard(api);
    const user = userEvent.setup();
    const card = await cardNamed("Before revision");
    await waitFor(() => expect(within(card).getByText("111")).toBeDefined());
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const name = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    await user.clear(name);
    await user.type(name, "Shop, week");

    // Someone else saves the dashboard, and the server restarts.
    api.board = { ...api.board, description: "Changed by someone else", revision: 2 };
    api.refuseDashboard = restarting();
    await readAgain(tab);
    await screen.findByText(BEHIND);
    expect(within(await cardNamed("Before revision")).getByText("111")).toBeDefined();
    expect(screen.getByRole("textbox", { name: "Name" })).toBe(name);
    expect(document.activeElement).toBe(name);
    await user.keyboard("ly");

    api.refuseDashboard = null;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(BEHIND)).toBeNull());
    expect(name.value).toBe("Shop, weekly");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("dialog", { name: "Someone else saved this dashboard" });
    expect(api.board).toMatchObject({ revision: 2, description: "Changed by someone else" });
    expect(
      api
        .callsTo("PUT", new RegExp(`/dashboards/${DASHBOARD_ID}$`))
        .map((sent) => sent.body?.revision),
    ).toEqual([1]);
  });

  it.each([
    ["not theirs to see", 403, "forbidden", "You don't have access to this dashboard"],
    ["gone", 404, "not-found", "This dashboard is not available"],
  ] as const)("takes the page when the dashboard is %s", async (_what, status, code, title) => {
    const api = shop();
    const tab = openDashboard(api);
    await cardNamed("Before revision");
    api.refuseDashboard = refuse(status, code, "Not for you.");
    await readAgain(tab);
    await screen.findByRole("heading", { name: title });
    expect(document.querySelector(".dash-card")).toBeNull();
    expect(screen.queryByText(BEHIND)).toBeNull();
  });
});
