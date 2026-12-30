import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeFiles } from "../files.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A card's file that a limit cut is told of where it was downloaded from:
 * on that card, and in the card opened large, over which no toast shows.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  URL.createObjectURL = vi.fn(() => "blob:novi");
  URL.revokeObjectURL = vi.fn();
});

const SAID =
  "“Orders by status.csv” has 2 rows; the answer has more. Narrow it with a filter, or ask an administrator to raise the limit.";

/** Two cards, over a server that writes two rows of an answer of three. */
function shop() {
  const api = new FakeDashboardApi();
  const card = (question: (typeof QUESTIONS)["orders"]["question"], x: number, id: string) =>
    questionCard(shownOf(question), { x, y: 0, w: 12, h: 7 }, { id, questionId: question.id });
  api.board = dashboard({
    cards: [
      card(QUESTIONS.byStatus.question, 0, "0193b000-0000-7000-8000-0000000c0201"),
      card(QUESTIONS.orders.question, 12, "0193b000-0000-7000-8000-0000000c0202"),
    ],
  });
  api.files = new FakeFiles(api.filesGate);
  api.files.limit = 2;
  api.files.rows = ["1", "2", "3"];
  return api;
}

const lines = (box: HTMLElement) =>
  [...box.querySelectorAll(".run-downloads > p")].map((line) => line.textContent?.trim());

describe("a card's file a limit cut", () => {
  useBoxes(1200, 800);

  it("is told of on its card alone, once it has ended", async () => {
    const api = shop();
    api.filesGate.close();
    openDashboard(api);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Orders by status" });
    const other = await screen.findByRole("region", { name: "Orders" });
    await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
    await user.click(await screen.findByRole("menuitem", { name: "CSV" }));
    await waitFor(() => expect(api.callsTo("POST", /\/download$/)).toHaveLength(1));
    expect(lines(card)).toEqual([]);
    api.filesGate.release();
    await waitFor(() => expect(lines(card)).toEqual([SAID]));
    expect(lines(other)).toEqual([]);
    await user.click(within(card).getByRole("button", { name: "Dismiss" }));
    expect(lines(card)).toEqual([]);
    // The answer on the card is whole: its menu says nothing of what can end a file.
    await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByText(/^Download up to/)).toBeNull();
  });

  it("is not told of on the card once the card has run again", async () => {
    const api = shop();
    api.filesGate.close();
    openDashboard(api);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Orders by status" });
    const choose = async (name: string) => {
      await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
      await user.click(await screen.findByRole("menuitem", { name }));
    };
    await choose("CSV");
    await waitFor(() => expect(api.callsTo("POST", /\/download$/)).toHaveLength(1));
    const runs = api.runs.length;
    await choose("Refresh");
    await waitFor(() => expect(api.runs.length).toBeGreaterThan(runs));
    await waitFor(() => expect(card.querySelector(".run-status")).toBeNull());
    api.filesGate.release();
    const toast = await screen.findByText(
      "“Orders by status.csv” has 2 rows; the answer has more.",
    );
    expect(toast.closest(".ui-toast")).not.toBeNull();
    expect(lines(card)).toEqual([]);
  });

  it("is told of in the card opened large, and on the card when that is closed", async () => {
    const api = shop();
    openDashboard(api);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Orders by status" });
    await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    const dialog = await screen.findByRole("dialog", { name: "Orders by status" });
    await user.click(within(dialog).getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("menuitem", { name: "CSV" }));
    await waitFor(() => expect(lines(dialog)).toEqual([SAID]));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(lines(card)).toEqual([SAID]);
  });
});
