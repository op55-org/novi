import { dashboardRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * Full screen shows the dashboard alone, so what floats over it (a
 * filter's control, a card's menu, a toast) is put inside it, where it
 * shows and takes the keyboard.
 */

const status = parameter("Status", "text", { id: "status" });

/** The test document has no full screen: one that behaves as a browser's does. */
let shown: Element | null = null;
const original = Element.prototype.requestFullscreen;
beforeEach(() => {
  shown = null;
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => shown });
  Element.prototype.requestFullscreen = function (this: Element) {
    shown = this;
    document.dispatchEvent(new Event("fullscreenchange"));
    return Promise.resolve();
  };
  document.exitFullscreen = () => {
    shown = null;
    document.dispatchEvent(new Event("fullscreenchange"));
    return Promise.resolve();
  };
});
afterEach(() => {
  Element.prototype.requestFullscreen = original;
  Reflect.deleteProperty(document, "fullscreenElement");
});

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(QUESTIONS.orders.question),
        { x: 0, y: 0, w: 6, h: 4 },
        {
          questionId: QUESTIONS.orders.question.id,
          wiring: [{ parameterId: status.id, target: columnTarget("status") }],
        },
      ),
    ],
  });
  return api;
}

describe("a dashboard full screen", () => {
  useBoxes(1200, 800);

  it("keeps a filter's control, a card's menu, and a toast inside what is shown", async () => {
    const api = shop();
    openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Full screen" }));
    await waitFor(() => expect(shown).not.toBeNull());
    const full = shown as Element;

    await user.click(screen.getByRole("button", { name: /^Status/ }));
    const control = await screen.findByRole("dialog", { name: "Status" });
    expect(full.contains(control)).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Status" })).toBeNull());

    await user.click(screen.getByRole("button", { name: "Options for Orders" }));
    const menu = await screen.findByRole("menu");
    expect(full.contains(menu)).toBe(true);
    expect(menu.contains(document.activeElement)).toBe(true);
    // A download the fake cannot give: its failure is said in a toast, inside too.
    await user.click(within(menu).getByRole("menuitem", { name: "CSV" }));
    const toast = await screen.findByText("Novi could not download this question");
    expect(full.contains(toast)).toBe(true);
    // It named the revisions the page shows, of the dashboard and of the card's question.
    expect(api.callsTo("POST", /\/download$/)[0]?.body).toMatchObject({
      format: "csv",
      revision: 1,
      questionRevision: 1,
    });

    // Back from full screen, they float over the page again.
    await user.click(screen.getByRole("button", { name: "Leave full screen" }));
    await waitFor(() => expect(shown).toBeNull());
    await user.click(screen.getByRole("button", { name: "Options for Orders" }));
    expect(full.contains(await screen.findByRole("menu"))).toBe(false);
  });

  it("says inside what is shown that it could not be read again, with Retry", async () => {
    const api = shop();
    const tab = openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Full screen" }));
    await waitFor(() => expect(shown).not.toBeNull());
    const full = shown as Element;
    const BEHIND = "Novi could not read this page again.";
    api.refuseDashboard = refuse(503, "unavailable", "Novi's server is restarting. Try again.");
    const readAgain = () =>
      act(() =>
        tab.queryClient.refetchQueries({
          queryKey: apiKey(dashboardRoutes.get, { params: { id: DASHBOARD_ID } }),
        }),
      );
    await readAgain();
    expect(full.contains(await screen.findByText(BEHIND))).toBe(true);
    expect(screen.getAllByText(BEHIND)).toHaveLength(1);

    // Leaving full screen, the page says it where it does elsewhere.
    await user.click(screen.getByRole("button", { name: "Leave full screen" }));
    await waitFor(() => expect(full.contains(screen.getByText(BEHIND))).toBe(false));
    await user.click(screen.getByRole("button", { name: "Full screen" }));
    await waitFor(() => expect(full.contains(screen.getByText(BEHIND))).toBe(true));

    api.refuseDashboard = null;
    await user.click(within(full as HTMLElement).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText(BEHIND)).toBeNull());
    expect(shown).toBe(full);
  });
});
