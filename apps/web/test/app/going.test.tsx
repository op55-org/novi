import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dashboard, id, textCard } from "../dashboards/fixtures.ts";
import { FakeDashboardApi, openDashboard } from "../dashboards/harness.tsx";

/**
 * Going somewhere puts the keyboard at the start of the page's main area.
 * An address that changes under what the person is on leaves it where it
 * is (what a first save does is with each page that has one).
 */

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};
const sized = (width: number, height: number) =>
  (window as Happy).happyDOM?.setViewport({ width, height });

afterEach(() => {
  sized(1024, 768);
  vi.unstubAllGlobals();
});

const main = () => screen.getByRole("main");
const at = { x: 0, y: 0, w: 8, h: 4 };

/** A dashboard with two tabs. */
async function open() {
  const api = new FakeDashboardApi();
  const [first, second] = [id(), id()];
  api.board = dashboard({
    tabs: [
      { id: first, name: "Sales" },
      { id: second, name: "Stock" },
    ],
    cards: [
      textCard("Weekly", { ...at, tabId: first }),
      textCard("Daily", { ...at, tabId: second }),
    ],
  });
  const app = openDashboard(api);
  const user = userEvent.setup();
  await screen.findByRole("tab", { name: "Stock" });
  return { api, app, user, second };
}

describe("the keyboard", () => {
  it("is left alone on the first load", async () => {
    await open();
    expect(document.activeElement).toBe(document.body);
  });

  it("starts at the main area of each page the person goes to, by a link and by Back", async () => {
    const { app, user } = await open();
    await user.click(screen.getByRole("link", { name: "Home" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/"));
    await waitFor(() => expect(document.activeElement).toBe(main()));
    await screen.findByRole("heading", { level: 1 });
    screen.getAllByRole("link")[0]?.focus();
    act(() => app.router.history.back());
    await screen.findByRole("tab", { name: "Stock" });
    expect(document.activeElement).toBe(main());
  });

  it("starts there too when the person goes by the phone's menu, and at its button when not", async () => {
    sized(390, 844);
    const { app, user } = await open();
    const button = screen.getByRole("button", { name: "Open menu" });
    await user.click(button);
    await user.click(await screen.findByRole("button", { name: "Close menu" }));
    await waitFor(() => expect(document.activeElement).toBe(button));
    await user.click(button);
    const menu = within(await screen.findByRole("dialog", { name: "Menu" }));
    await user.click(menu.getByRole("link", { name: "Home" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull());
    expect(app.router.state.location.pathname).toBe("/");
    await waitFor(() => expect(document.activeElement).toBe(main()));
  });

  it("stays on a tab whose name is written into the address", async () => {
    const { app, user, second } = await open();
    const stock = screen.getByRole("tab", { name: "Stock" });
    await user.click(stock);
    await waitFor(() => expect(app.router.state.location.search).toEqual({ "~tab": second }));
    await screen.findByText("Daily");
    expect(stock.isConnected).toBe(true);
    expect(document.activeElement).toBe(stock);
  });
});

describe("an address that took the place of another", () => {
  /** A dashboard made by its first save, whose name was typed in as the answer came. */
  async function made() {
    const api = new FakeDashboardApi();
    const key = id();
    api.drafts.set(key, {
      kind: "dashboard",
      id: key,
      name: "Shop",
      description: null,
      collectionId: dashboard().collectionId,
      parameters: [],
      tabs: [],
      cards: [textCard("Weekly", at)],
      replaces: null,
      questions: [],
      expiresAt: "2027-12-31T00:00:00.000Z",
    });
    const app = openDashboard(api, `/drafts/${key}`);
    const user = userEvent.setup();
    const dialog = within(await screen.findByRole("dialog", { name: "New dashboard" }));
    await user.click(dialog.getByRole("button", { name: "Open editor" }));
    await screen.findByRole("button", { name: "Save" });
    return { api, app, user };
  }

  it("is gone to when it is of something else", async () => {
    const { app, user } = await made();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await screen.findByRole("heading", { name: "Account", level: 1 });
    expect(app.router.state.location.pathname).toBe("/account");
    expect(document.activeElement).toBe(main());
  });

  it("is gone to when the person comes back to it from elsewhere", async () => {
    const { app, user } = await made();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Edit" });
    // What had the keyboard is gone with the editor: it is on the page, not lost.
    expect(document.activeElement).toBe(main());
    await user.click(screen.getByRole("link", { name: "Home" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/"));
    screen.getAllByRole("link")[0]?.focus();
    act(() => app.router.history.back());
    await screen.findByRole("button", { name: "Edit" });
    expect(document.activeElement).toBe(main());
  });
});
