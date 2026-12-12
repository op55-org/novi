import type { ResultColumn, ResultSet } from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  column,
  FakeDashboardApi,
  openDashboard,
  question,
  resultOf,
  shownOf,
} from "./harness.tsx";

/**
 * A dashboard card's table the row limit cut reads on: windows of the
 * card as the dashboard saved it, under the filters its answer ran with,
 * at the revisions the page read. While the dashboard is edited, its
 * cards run as the draft holds them, and a table cut short stays the rows
 * it holds.
 */

const CARD = "0193b000-0000-7000-8000-0000000c0601";
const STATUSES = ["Paid", "Shipped", "Refunded"];
const ROWS = Array.from({ length: 3_000 }, (_, index) => ({
  id: index + 1,
  status: STATUSES[index % 3] ?? null,
}));
const COLUMNS: ResultColumn[] = [
  column("id", "ID", "breakout", "integer"),
  column("status", "Status", "breakout", "string", {
    schema: null,
    table: "orders",
    column: "status",
  }),
];
const everyOrder = {
  ...question(
    "0193b000-0000-7000-8000-00000000a601",
    "Every order",
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: null, table: "orders" },
      stages: [{}],
    },
    "table",
  ),
  revision: 4,
};
const status = parameter("Status", "text", { id: "status", values: { source: "targets" } });

function shop() {
  const api = new FakeDashboardApi();
  api.questions.set(everyOrder.id, everyOrder);
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(everyOrder),
        { x: 0, y: 0, w: 24, h: 8 },
        {
          id: CARD,
          questionId: everyOrder.id,
          wiring: [{ parameterId: status.id, target: columnTarget("status") }],
        },
      ),
    ],
  });
  api.answer = (): ResultSet => ({
    ...resultOf(
      COLUMNS,
      ROWS.slice(0, 2_000).map((row) => [row.id, row.status ?? ""]),
    ),
    truncated: true,
    readsOn: true,
  });
  const windows = new WindowsFixture({ columns: COLUMNS, rows: ROWS });
  api.windows.set(CARD, windows);
  return { api, windows };
}

const card = () => screen.findByRole("region", { name: "Every order" });

describe("a dashboard card's table the row limit cut", () => {
  useBoxes(1200, 800);

  it("reads on through the card's window route, at the revisions the page read", async () => {
    const { api, windows } = shop();
    openDashboard(api);
    await waitFor(() => expect(windows.asked.length).toBeGreaterThan(0));
    // Its answer was read past the cache, so its first reading is too: no window is older.
    expect(api.windowCalls[0]).toEqual({
      cardId: CARD,
      body: {
        revision: api.board.revision,
        questionRevision: 4,
        parameters: {},
        view: { version: 1, sort: [] },
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 512 },
        reading: null,
        fresh: true,
      },
    });
    expect(await within(await card()).findByText(/Opened/)).toBeDefined();
    expect(within(await card()).queryByText(/^Showing the first/)).toBeNull();
  });

  it("reads on under the filters' values its answer ran with, and in the card expanded", async () => {
    const { api, windows } = shop();
    openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid&~expand=${CARD}`);
    await waitFor(() => expect(windows.asked.length).toBeGreaterThan(0));
    const asked = api.runs.at(-1)?.parameters;
    expect(asked).toEqual({ status: "Paid" });
    expect(
      api.windowCalls.every(
        (call) => JSON.stringify(call.body?.parameters) === JSON.stringify(asked),
      ),
    ).toBe(true);
    const expanded = await screen.findByRole("dialog");
    expect(await within(expanded).findByText(/Opened/)).toBeDefined();
  });

  it("stays the rows it holds while the dashboard is edited", async () => {
    const { api } = shop();
    openDashboard(api);
    await waitFor(() => expect(api.windowCalls.length).toBeGreaterThan(0));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    const calls = api.windowCalls.length;
    await waitFor(async () =>
      expect((await card()).querySelector(".viz__notice")?.textContent).toMatch(
        /^Showing the first 2,000 rows/,
      ),
    );
    expect(api.windowCalls.length).toBe(calls);
  });

  it("says a window of a dashboard saved since is out of date, and its Refresh reads the dashboard as it is now", async () => {
    const { api } = shop();
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const opened = api.board.revision;
    // Someone saves the dashboard: the card's next window is of a dashboard gone by.
    api.board = { ...api.board, revision: opened + 1 };
    const scroller = region.querySelector<HTMLElement>(".hg-scroller");
    if (scroller === null) throw new Error("No grid.");
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(region.textContent).toContain("These rows are out of date."));
    const notice = region.querySelector<HTMLElement>(".hg-status");
    const refresh = notice?.querySelector("button");
    expect(refresh?.textContent).toBe("Refresh");
    const runs = api.runs.length;
    fireEvent.click(refresh as HTMLElement);
    // The dashboard as it is now, and the card run past the cache: a new reading at its revision.
    await waitFor(() =>
      expect(
        api.windowCalls.some(
          (call) => call.body?.revision === opened + 1 && call.body?.reading === null,
        ),
      ).toBe(true),
    );
    expect(api.runs.length).toBeGreaterThan(runs);
    await waitFor(() => expect(region.textContent).not.toContain("These rows are out of date."));
  });

  it("reads the card again on Refresh under its table, and its table past the cache", async () => {
    const { api, windows } = shop();
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const runs = api.runs.length;
    const asked = windows.asked.length;
    const footer = region.querySelector<HTMLElement>(".viz-reading .viz__footer");
    if (footer === null) throw new Error("No line under the table.");
    fireEvent.click(within(footer).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.runs.length).toBeGreaterThan(runs));
    await waitFor(() => expect(windows.asked.length).toBeGreaterThan(asked));
    const after = windows.asked.slice(asked);
    expect(after[0]?.reading).toBeNull();
    expect(after.every((ask) => ask.fresh)).toBe(true);
  });

  it("takes no clicks on rows out of date, and closes the menu a click opened when its reading ends", async () => {
    const { api, windows } = shop();
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const grid = region.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    const scroller = region.querySelector<HTMLElement>(".hg-scroller");
    if (grid === null || scroller === null) throw new Error("No grid.");
    const menu = () => screen.queryByRole("menu", { name: "Explore this value" });
    // A menu on the first row's first cell.
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    await waitFor(() => expect(menu()).not.toBeNull());
    // The reading ends while the menu is open; a scroll, which leaves the focus in the menu,
    // asks for a window, refused: the menu goes.
    windows.expireAll();
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(region.textContent).toContain("These rows are out of date."));
    await waitFor(() => expect(menu()).toBeNull());
    // Its rows act on nothing.
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(menu()).toBeNull();
  });

  it("keeps the focus on a heading the keyboard sorted by where its rows came in no particular order", async () => {
    const { api, windows } = shop();
    const cutShort = api.answer;
    api.answer = (...args) => ({
      ...cutShort(...args),
      readsOn: { code: "no-order", message: "These rows are in no particular order." },
    });
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const grid = region.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    const focused = () =>
      document.activeElement?.closest("[role=columnheader]")?.querySelector(".hg-title")
        ?.textContent;
    // The first heading, then the next: Status.
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(focused()).toBe("Status");
    fireEvent.keyDown(grid, { key: "Enter" });
    // Sorted, the table reads on in place of the rows it held, and the heading keeps the focus.
    await waitFor(() =>
      expect(windows.asked[0]?.view.sort).toEqual([{ column: "status", direction: "asc" }]),
    );
    await within(region).findByText(/Opened/);
    await waitFor(() => expect(focused()).toBe("Status"));
  });
});
