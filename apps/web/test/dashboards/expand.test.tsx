import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

/**
 * A card's "Expand": the answer on screen, with the dashboard's filters, at
 * the window's size inside the dashboard, with its table view, download,
 * picture, and drills, built from the same reading and answer as the card; closed
 * by Escape and by Back. "Open saved question" goes to the question as saved.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const CARD = "0193b000-0000-7000-8000-0000000c0101";
const status = parameter("Status", "text", {
  id: "status",
  values: { source: "targets" },
  multiple: true,
});

function shop() {
  const api = new FakeDashboardApi();
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(QUESTIONS.byStatus.question),
        { x: 0, y: 0, w: 12, h: 7 },
        {
          id: CARD,
          questionId: QUESTIONS.byStatus.question.id,
          wiring: [{ parameterId: status.id, target: columnTarget("status") }],
        },
      ),
    ],
  });
  return api;
}

async function expand(user: ReturnType<typeof userEvent.setup>) {
  const card = await screen.findByRole("region", { name: "Orders by status" });
  await waitFor(() => expect(card.querySelector("[role=figure]")).not.toBeNull());
  await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
  const menu = await screen.findByRole("menu");
  const items = within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent);
  // Expand comes first; "Open saved question" stays.
  expect(items.slice(0, 2)).toEqual(["Expand", "Open saved question"]);
  await user.click(within(menu).getByRole("menuitem", { name: "Expand" }));
  return screen.findByRole("dialog", { name: "Orders by status" });
}

describe("expanding a card", () => {
  useBoxes(1200, 800);

  it("shows the answer on screen, filtered as the dashboard is, with the card's drills inside it", async () => {
    const api = shop();
    const tab = openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid`);
    const user = userEvent.setup();
    const dialog = await expand(user);
    // The dashboard's filter, said; the card's answer, not another run.
    expect(within(dialog).getByText("Status: Paid")).toBeDefined();
    // What opens the question says it opens it as saved, without these filters.
    expect(within(dialog).getByRole("button", { name: "Open saved question" })).toBeDefined();
    const runs = api.runs.length;
    expect(tab.router.state.location.search).toMatchObject({ "~expand": CARD, status: "Paid" });
    const figure = await waitFor(() => {
      const found = dialog.querySelector<HTMLElement>("[role=figure]");
      if (!found) throw new Error("Not drawn yet.");
      return found;
    });
    expect(api.runs).toHaveLength(runs);

    // A click on it offers what a click on the card offers, over it.
    figure.focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    expect(dialog.contains(menu)).toBe(true);
    expect(await within(menu).findByRole("menuitem", { name: "See these Orders" })).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // Its table, and its download.
    await user.click(within(dialog).getByRole("button", { name: "Show as table" }));
    expect(await within(dialog).findByRole("grid")).toBeDefined();
    await user.click(within(dialog).getByRole("button", { name: "Download" }));
    expect(await screen.findByRole("menuitem", { name: "CSV" })).toBeDefined();
    await user.keyboard("{Escape}");

    // Escape closes it, and the page is where it was.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tab.router.state.location.search).toMatchObject({ status: "Paid" });
    expect(tab.router.state.location.search).not.toHaveProperty("expand");
  });

  it("offers the chart on screen as a picture, saved under the card's title, and none for its table", async () => {
    URL.createObjectURL = vi.fn(() => "blob:novi");
    URL.revokeObjectURL = vi.fn();
    const saved: string[] = [];
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      const api = shop();
      openDashboard(api);
      const user = userEvent.setup();
      const dialog = await expand(user);
      await waitFor(() => expect(dialog.querySelector("[role=figure]")).not.toBeNull());
      await user.click(within(dialog).getByRole("button", { name: "Download" }));
      const menu = await screen.findByRole("menu");
      expect(within(menu).getByText("Picture of the chart")).toBeDefined();
      await user.click(within(menu).getByRole("menuitem", { name: "SVG" }));
      await waitFor(() => expect(saved).toEqual(["Orders by status.svg"]));

      // A table is not a picture: its rows are downloaded instead.
      await user.click(within(dialog).getByRole("button", { name: "Show as table" }));
      await within(dialog).findByRole("grid");
      await user.click(within(dialog).getByRole("button", { name: "Download" }));
      await screen.findByRole("menuitem", { name: "CSV" });
      expect(screen.queryByRole("menuitem", { name: "SVG" })).toBeNull();
    } finally {
      clicked.mockRestore();
    }
  });

  it("offers no table of a card drawn as one, in its menu or expanded", async () => {
    const api = shop();
    const [card] = api.board.cards;
    if (card?.kind !== "question") throw new Error("No question's card.");
    card.overrides = { visualization: { type: "table", settings: {} } };
    openDashboard(api);
    const user = userEvent.setup();
    const region = await screen.findByRole("region", { name: "Orders by status" });
    await within(region).findByRole("grid");
    await user.click(within(region).getByRole("button", { name: "Options for Orders by status" }));
    expect(screen.queryByRole("menuitem", { name: /^Show as/ })).toBeNull();
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    const dialog = await screen.findByRole("dialog", { name: "Orders by status" });
    await within(dialog).findByRole("grid");
    expect(within(dialog).queryByRole("button", { name: "Show as table" })).toBeNull();
  });

  it("offers no table of a card with no answer, in its menu or expanded", async () => {
    const api = shop();
    const [card] = api.board.cards;
    if (card?.kind !== "question") throw new Error("No question's card.");
    // Drawn as what someone chose, which the page knows without an answer.
    card.overrides = { visualization: { type: "bar", settings: {} } };
    api.answer = () => ({ code: "query-failed", message: "The database refused the query." });
    openDashboard(api);
    const user = userEvent.setup();
    const region = await screen.findByRole("region", { name: "Orders by status" });
    await within(region).findByText(/The database refused the query/);
    await user.click(within(region).getByRole("button", { name: "Options for Orders by status" }));
    expect(screen.queryByRole("menuitem", { name: /^Show as/ })).toBeNull();
    await user.click(await screen.findByRole("menuitem", { name: "Expand" }));
    const dialog = await screen.findByRole("dialog", { name: "Orders by status" });
    await within(dialog).findByText(/The database refused the query/);
    expect(within(dialog).queryByRole("button", { name: "Show as table" })).toBeNull();
  });

  it("is closed by Back, and opened again by Forward", async () => {
    const api = shop();
    const tab = openDashboard(api);
    const user = userEvent.setup();
    await expand(user);
    act(() => tab.router.history.back());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tab.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
    act(() => tab.router.history.forward());
    expect(await screen.findByRole("dialog", { name: "Orders by status" })).toBeDefined();
  });

  it("opens from an address, and closes in place", async () => {
    const api = shop();
    const tab = openDashboard(api, `/dashboard/${DASHBOARD_ID}?~expand=${CARD}`);
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Orders by status" });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tab.router.state.location.pathname).toBe(`/dashboard/${DASHBOARD_ID}`);
  });

  it("keeps a filter whatever it is called apart from the card it expands", async () => {
    // A filter whose slug is "expand", as the API or an agent may make one, set to Paid.
    const named = { ...status, name: "Expand", slug: "expand" };
    const api = shop();
    api.board = { ...api.board, parameters: [named] };
    const tab = openDashboard(api, `/dashboard/${DASHBOARD_ID}?expand=Paid`);
    const user = userEvent.setup();
    const dialog = await expand(user);
    expect(within(dialog).getByText("Expand: Paid")).toBeDefined();
    expect(tab.router.state.location.search).toMatchObject({ expand: "Paid", "~expand": CARD });
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(tab.router.state.location.search).toEqual({ expand: "Paid" });
  });

  it("closes when its question goes out of the person's sight, and leaves the address", async () => {
    const api = shop();
    const tab = openDashboard(api, `/dashboard/${DASHBOARD_ID}?~expand=${CARD}`);
    await screen.findByRole("dialog", { name: "Orders by status" });
    api.board = {
      ...api.board,
      cards: api.board.cards.map((card) =>
        card.kind === "question" ? { ...card, question: { available: false as const } } : card,
      ),
    };
    await act(() => tab.queryClient.invalidateQueries());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(tab.router.state.location.search).toEqual({}));
    expect(
      await screen.findByRole("region", { name: "A question you don't have access to" }),
    ).toBeDefined();
  });

  it("is not offered while editing", async () => {
    const api = shop();
    openDashboard(api);
    const user = userEvent.setup();
    await screen.findByRole("region", { name: "Orders by status" });
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(document.querySelector(".react-grid-layout")).not.toBeNull());
    const card = await screen.findByRole("region", { name: "Orders by status" });
    await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "Expand" })).toBeNull();
  });
});

type Happy = Window & {
  happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
};

describe("expanding a card on a phone", () => {
  useBoxes(390, 300);

  it("fills the window, and closes with Back", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const api = shop();
      const tab = openDashboard(api);
      const user = userEvent.setup();
      const dialog = await expand(user);
      expect(dialog.getAttribute("data-size")).toBe("window");
      act(() => tab.router.history.back());
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

describe("a card on a source Novi copies", () => {
  useBoxes(1200, 800);

  it("says when its answer was kept from before, on the card and when expanded, and refreshes it", async () => {
    const api = shop();
    const computedAt = new Date(Date.now() - 3 * 60_000).toISOString();
    api.answer = () => ({
      ...QUESTIONS.byStatus.answer(),
      computedAt,
      fromCache: !api.runs.at(-1)?.fresh,
    });
    openDashboard(api, `/dashboard/${DASHBOARD_ID}`);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Orders by status" });
    await within(card).findByRole("button", { name: "Computed 3 minutes ago. Refresh" });
    const dialog = await expand(user);
    within(dialog).getByText("From the cache, computed 3 minutes ago");
    await user.click(within(dialog).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(within(dialog).queryByText(/^From the cache/)).toBeNull());
    expect(api.runs.at(-1)).toMatchObject({ cardIds: [CARD], fresh: true });
    expect(within(card).queryByRole("button", { name: /^Computed/, hidden: true })).toBeNull();
  });

  it("says how old its data is in its menu and when expanded, in the zone of the answer's times", async () => {
    const api = shop();
    // The copy was taken at 23:30 UTC on 9 December: 13:30 on the 10th in Kiritimati.
    api.answer = () => ({
      ...QUESTIONS.byStatus.answer(),
      timeZone: "Pacific/Kiritimati",
      asOf: "2026-12-09T23:30:00.000Z",
    });
    openDashboard(api, `/dashboard/${DASHBOARD_ID}`);
    const user = userEvent.setup();
    const card = await screen.findByRole("region", { name: "Orders by status" });
    await waitFor(() => expect(card.querySelector("[role=figure]")).not.toBeNull());
    await user.click(within(card).getByRole("button", { name: "Options for Orders by status" }));
    const menu = await screen.findByRole("menu");
    const said = within(menu).getByText(/^Data as of /).textContent;
    // The date is said when it is not today there, and the year when it is not this year.
    expect(said).toMatch(/^Data as of (Dec 10(, 2026)?, )?1:30\sPM$/);
    await user.keyboard("{Escape}");
    const dialog = await expand(user);
    expect(within(dialog).getByText(/^Data as of /).textContent).toBe(said);
  });
});
