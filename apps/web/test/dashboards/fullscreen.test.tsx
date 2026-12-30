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
 * Full screen shows the dashboard alone, so whatever opens over it (a
 * dialog, a menu, a drawer, a toast) is put inside it, where it shows and
 * takes the pointer and the keyboard. A browser can take Escape for
 * itself and leave full screen: what was open is then still open.
 */

const status = parameter("Status", "text", { id: "status" });

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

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
  (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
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

  /** The dashboard full screen, and what a person does in it. */
  async function enter() {
    const api = shop();
    if (api.person) api.person = { ...api.person, delivery: true };
    const app = openDashboard(api);
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    const press = async (name: string | RegExp) =>
      user.click(await screen.findByRole("button", { name }));
    const choose = async (name: string | RegExp) =>
      user.click(await screen.findByRole("menuitem", { name }));
    await press("Full screen");
    await waitFor(() => expect(shown).not.toBeNull());
    return { api, app, user, press, choose, full: shown as Element };
  }
  type Entered = Awaited<ReturnType<typeof enter>>;

  const DIALOGS: {
    what: string;
    name: string | RegExp;
    open(page: Entered): Promise<void>;
    /** What must be done once, before it is opened. */
    first?(page: Entered): Promise<void>;
    role?: "alertdialog";
    close?: string;
    phone?: boolean;
  }[] = [
    { what: "Share", name: "Share “Shop overview”", open: ({ press }) => press("Share") },
    {
      what: "Subscribe",
      name: "Subscribe",
      open: async ({ press, choose }) => {
        await press("More");
        await choose(/^Subscribe/);
      },
    },
    {
      what: "History",
      name: "History",
      open: async ({ press, choose }) => {
        await press("More");
        await choose("History");
      },
    },
    {
      what: "a card opened large",
      name: "Orders",
      open: async ({ press, choose }) => {
        await press("Options for Orders");
        await choose("Expand");
      },
    },
    {
      what: "the filters' sheet of a phone",
      name: "Filters",
      phone: true,
      open: ({ press }) => press(/^Filters/),
    },
    {
      what: "the questions to add",
      name: "Add a question",
      first: ({ press }) => press("Edit"),
      open: async ({ press, choose }) => {
        await press("Add");
        await choose("Saved question");
      },
    },
    {
      what: "a link to add",
      name: "Add a link",
      first: ({ press }) => press("Edit"),
      open: async ({ press, choose }) => {
        await press("Add");
        await choose("Link");
      },
    },
    {
      what: "a filter's settings",
      name: "Status",
      first: ({ press }) => press("Edit"),
      open: ({ press }) => press(/^Status/),
    },
    {
      what: "a confirmation",
      name: "Leave without saving?",
      role: "alertdialog",
      close: "Cancel",
      first: async ({ press, user }) => {
        await press("Edit");
        await user.type(await screen.findByRole("textbox", { name: "Name" }), " now");
      },
      open: async ({ app }) => {
        void app.router.navigate({ to: "/" });
      },
    },
  ];

  it.each(DIALOGS)(
    "opens $what inside what is shown, where its button and Escape close it and leave full screen on",
    async ({ name, open, first, role = "dialog", close = "Close", phone }) => {
      if (phone) (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
      const page = await enter();
      await first?.(page);
      const gone = () => waitFor(() => expect(screen.queryByRole(role, { name })).toBeNull());

      await open(page);
      const dialog = await screen.findByRole(role, { name });
      expect(page.full.contains(dialog)).toBe(true);
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await page.user.click(within(dialog).getByRole("button", { name: close }));
      await gone();
      expect(shown).toBe(page.full);

      await open(page);
      const again = await screen.findByRole(role, { name });
      await waitFor(() => expect(again.contains(document.activeElement)).toBe(true));
      await page.user.keyboard("{Escape}");
      await gone();
      expect(shown).toBe(page.full);
    },
  );

  it("keeps what was open, and what was typed in it, as full screen ends under it", async () => {
    const page = await enter();
    await page.press("Edit");
    await page.press("Add");
    await page.choose("Link");
    const address = await screen.findByRole("textbox", { name: /^Address/ });
    await page.user.type(address, "https://example.com/a");
    // The browser takes Escape for itself: the page hears only that full screen ended.
    await act(() => document.exitFullscreen());
    expect(shown).toBeNull();
    const dialog = screen.getByRole("dialog", { name: "Add a link" });
    expect(address.isConnected).toBe(true);
    expect(within(dialog).getByRole("textbox", { name: /^Address/ })).toBe(address);
    expect((address as HTMLInputElement).value).toBe("https://example.com/a");
    expect(document.activeElement).toBe(address);
    await page.user.type(address, "bc");
    await page.user.click(within(dialog).getByRole("button", { name: "Add link" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a link" })).toBeNull());
    expect(await screen.findByText(/example\.com\/abc/)).toBeDefined();

    // Escape, which the page hears now, closes the next.
    await page.press("Add");
    await page.choose("Link");
    await screen.findByRole("dialog", { name: "Add a link" });
    await page.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add a link" })).toBeNull());
  });

  it("keeps a filter's control, and a menu, open and working as full screen ends under them", async () => {
    const page = await enter();
    const ends = () => act(() => document.exitFullscreen());
    await page.press(/^Status/);
    const field = within(await screen.findByRole("dialog", { name: "Status" })).getByRole(
      "combobox",
    );
    await page.user.type(field, "Pai");
    await ends();
    await page.user.type(field, "d");
    expect((field as HTMLInputElement).value).toBe("Paid");
    await page.user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Status" })).toBeNull());

    await page.press("Full screen");
    await page.press("More");
    await screen.findByRole("menuitem", { name: "History" });
    await ends();
    await page.choose("History");
    await screen.findByRole("dialog", { name: "History" });
    await page.user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "History" })).toBeNull());
  });

  it("takes a drawer that was open into full screen with the page", async () => {
    openDashboard(shop());
    await screen.findByRole("region", { name: "Orders" });
    const user = userEvent.setup();
    const press = async (name: string | RegExp) =>
      user.click(await screen.findByRole("button", { name }));
    await press("Edit");
    await press(/^Status/);
    await screen.findByRole("dialog", { name: "Status" });
    await act(() => (document.querySelector(".dash") as Element).requestFullscreen());
    await waitFor(() =>
      expect(shown?.contains(screen.getByRole("dialog", { name: "Status" }))).toBe(true),
    );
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
