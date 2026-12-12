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
    expect(api.windowCalls[0]).toEqual({
      cardId: CARD,
      body: {
        revision: api.board.revision,
        questionRevision: 4,
        parameters: {},
        view: { version: 1, sort: [] },
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 512 },
        reading: null,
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
});
