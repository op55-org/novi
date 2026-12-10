import type { Card, Question } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { DASHBOARD_ID, dashboard, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Removing a card says so in a toast with Undo, which puts that card back
 * whatever was changed since. For the dashboard's own question, which goes
 * with its card, it says how many questions built on it stop running once
 * the dashboard is saved: only when there are any.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const OWN = "0193b000-0000-7000-8000-0000000a0001";
const SAVED = "0193b000-0000-7000-8000-0000000a0002";
const NOTE = "0193b000-0000-7000-8000-0000000a0003";

/** A dashboard with its own question (built on by `dependents` others), a saved one, and a heading. */
function office(dependents: number) {
  const api = new FakeDashboardApi();
  const own: Question = {
    ...QUESTIONS.orders.question,
    name: "Orders this week",
    collectionId: null,
    dashboardId: DASHBOARD_ID,
  };
  api.questions.set(own.id, own);
  const shown = shownOf(own);
  if (!shown.available) throw new Error("The dashboard's own question is not shown.");
  const heading: Card = {
    id: NOTE,
    tabId: null,
    x: 0,
    y: 6,
    w: 24,
    h: 2,
    kind: "heading",
    text: "Weekly numbers",
  };
  api.board = dashboard({
    cards: [
      questionCard(shown, { x: 0, y: 0, w: 12, h: 6 }, { id: OWN, questionId: own.id }),
      questionCard(
        shownOf(QUESTIONS.byStatus.question),
        { x: 12, y: 0, w: 12, h: 6 },
        { id: SAVED, questionId: QUESTIONS.byStatus.question.id },
      ),
      heading,
    ],
    questions: [
      {
        id: own.id,
        name: own.name,
        description: own.description,
        query: own.query,
        visualization: own.visualization,
        revision: own.revision,
      },
    ],
  });
  api.dependents.set(own.id, dependents);
  return api;
}

const toast = () => {
  const found = document.querySelector<HTMLElement>(".ui-toast");
  if (!found) throw new Error("No toast is shown.");
  return found;
};

async function edit(api: FakeDashboardApi) {
  openDashboard(api);
  const user = userEvent.setup();
  await screen.findByRole("region", { name: "Orders this week" });
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await screen.findByRole("button", { name: "Save" });
  // The editor's grid is loaded when editing starts.
  await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
  return user;
}

async function remove(user: ReturnType<typeof userEvent.setup>, name: string) {
  const card = await screen.findByRole("region", { name });
  await user.click(within(card).getByRole("button", { name: `Options for ${name}` }));
  await user.click(await screen.findByRole("menuitem", { name: "Remove" }));
}

describe("removing a card", () => {
  useBoxes(1200, 800);

  it("says how many questions built on the dashboard's own question stop running, and Undo puts it back", async () => {
    const api = office(2);
    const user = await edit(api);
    await remove(user, "Orders this week");
    await waitFor(() => expect(toast().textContent).toContain("Removed “Orders this week”"));
    expect(toast().textContent).toContain(
      "2 questions built on it will stop running when the dashboard is saved.",
    );
    // Something else changes before Undo: Undo puts back that card, and keeps the other change.
    await remove(user, "Weekly numbers");
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Weekly numbers" })).toBeNull(),
    );
    await user.click(within(toast()).getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("region", { name: "Weekly numbers" })).toBeDefined();
    expect(screen.queryByRole("region", { name: "Orders this week" })).toBeNull();
  });

  it("says it once for one built on, and nothing of the kind where none are", async () => {
    const one = office(1);
    const user = await edit(one);
    await remove(user, "Orders this week");
    await waitFor(() =>
      expect(toast().textContent).toContain(
        "A question built on it will stop running when the dashboard is saved.",
      ),
    );
  });

  it("says nothing of questions built on a saved question, which stays where it is", async () => {
    const api = office(3);
    const user = await edit(api);
    await remove(user, "Orders by status");
    await waitFor(() => expect(toast().textContent).toContain("Removed “Orders by status”"));
    expect(toast().textContent).not.toContain("stop running");
    await user.click(within(toast()).getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("region", { name: "Orders by status" })).toBeDefined();
    // Put back where it was: nothing is left to save.
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(api.saves).toEqual([]);
  });
});
