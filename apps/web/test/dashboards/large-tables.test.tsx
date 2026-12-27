import type { Json, ResultColumn, ResultSet } from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DATASOURCE } from "../questions/fixtures.tsx";
import { titleGoesWithTheWords, useBoxes } from "../visualization/harness.tsx";
import { windowAsk } from "../windows.ts";
import { columnTarget, DASHBOARD_ID, dashboard, parameter, questionCard } from "./fixtures.ts";
import {
  cardRows,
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
 * it holds. The fake server's run and windows both read the rows the
 * filters keep, and its windows refuse what its run refuses.
 */

const CARD = "0193b000-0000-7000-8000-0000000c0601";
const STATUSES = ["Paid", "Shipped", "Refunded"];
const ROWS = Array.from({ length: 9_000 }, (_, index) => ({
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

/** The dashboard, its card's table drawn with `settings` (its groups, say), over `rows`. */
function shop(settings: Record<string, Json> = {}, rows: readonly (typeof ROWS)[number][] = ROWS) {
  const api = new FakeDashboardApi();
  const saved = { ...everyOrder, visualization: { type: "table", settings } };
  api.questions.set(saved.id, saved);
  api.board = dashboard({
    parameters: [status],
    cards: [
      questionCard(
        shownOf(saved),
        { x: 0, y: 0, w: 24, h: 8 },
        {
          id: CARD,
          questionId: everyOrder.id,
          wiring: [{ parameterId: status.id, target: columnTarget("status") }],
        },
      ),
    ],
  });
  // The run keeps the first 2,000 of the rows the card's filters keep.
  api.answer = (_question, parameters, shown): ResultSet => {
    if (shown === undefined) throw new Error("A card's run without its card.");
    const { keeps } = cardRows(shown, parameters);
    const kept = rows.filter(keeps);
    return {
      ...resultOf(
        COLUMNS,
        kept.slice(0, 2_000).map((row) => [row.id, row.status ?? ""]),
      ),
      truncated: kept.length > 2_000,
      readsOn: true,
    };
  };
  const windows = new WindowsFixture({ columns: COLUMNS, rows });
  api.windows.set(CARD, windows);
  return { api, windows };
}

/** The dashboard's card as a pivot of orders by id and status, over 3,000 orders. */
function pivotShop() {
  const { api } = shop();
  const saved = {
    ...everyOrder,
    visualization: {
      type: "pivot",
      settings: { rows: "id", pivot: "status", measures: ["amount"], totals: true },
    },
  };
  api.questions.set(saved.id, saved);
  api.board = dashboard({
    cards: [
      questionCard(shownOf(saved), { x: 0, y: 0, w: 24, h: 8 }, { id: CARD, questionId: saved.id }),
    ],
  });
  const columns = [
    ...COLUMNS,
    { ...column("amount", "Amount", "aggregation", "integer"), additive: true },
  ];
  const rows = ROWS.slice(0, 3000).map((row) => ({ ...row, amount: 1 }));
  const windows = new WindowsFixture({ columns, rows });
  api.windows.set(CARD, windows);
  api.answer = () => ({
    ...resultOf(
      columns,
      windows.rows
        .slice(0, 2000)
        .map((row) => [Number(row.id), String(row.status), Number(row.amount)]),
    ),
    truncated: true,
    readsOn: true,
  });
  return { api, windows };
}

/**
 * The card as a pivot of six amounts by id, under `headings` statuses: every
 * row of the answer, or the first 2,000 of 3,000 where it is cut.
 */
function widePivotShop(headings: number, cut: boolean) {
  const { api } = pivotShop();
  const amounts = Array.from({ length: 6 }, (_, i) => `amount${i + 1}`);
  const wide = {
    ...everyOrder,
    visualization: {
      type: "pivot",
      settings: { rows: "id", pivot: "status", measures: amounts, totals: false },
    },
  };
  api.questions.set(wide.id, wide);
  api.board = dashboard({
    cards: [
      questionCard(shownOf(wide), { x: 0, y: 0, w: 24, h: 8 }, { id: CARD, questionId: wide.id }),
    ],
  });
  const columns = [
    ...COLUMNS,
    ...amounts.map((name, i) => ({
      ...column(name, `Amount ${i + 1}`, "aggregation", "integer"),
      additive: true,
    })),
  ];
  const rows = ROWS.slice(0, cut ? 3000 : headings).map((row, index) => ({
    id: row.id,
    status: `Status ${(index % headings) + 1}`,
    ...Object.fromEntries(amounts.map((name) => [name, 1])),
  }));
  const windows = new WindowsFixture({ columns, rows });
  api.windows.set(CARD, windows);
  api.answer = () => ({
    ...resultOf(
      columns,
      rows.slice(0, 2000).map((row) => [row.id, row.status, ...amounts.map(() => 1)]),
    ),
    truncated: cut,
    readsOn: true,
  });
  return { api, windows };
}

const card = () => screen.findByRole("region", { name: "Every order" });

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The table that reads on in a card's region. */
function cardGrid(region: HTMLElement): HTMLElement {
  const grid = region.querySelector<HTMLElement>(".viz-reading");
  if (grid === null) throw new Error("No table that reads on.");
  return grid;
}

/** The statuses of the rows a table shows read. */
const statusesShown = (grid: HTMLElement): string[] =>
  [...grid.querySelectorAll("[role=row]:not([data-state])")].flatMap((row) => {
    const cells = row.querySelectorAll("[role=gridcell]");
    return cells.length < 2 ? [] : [cells[1]?.textContent ?? ""];
  });

/** The heading with the page's focus, by its name; null where no heading has it. */
function headingFocused(): string | null {
  const heading = document.activeElement?.closest("[role=columnheader]");
  return heading?.querySelector(".hg-title")?.textContent ?? null;
}

/** Sorts the table in `inside` by a heading from the keyboard: the grid's focus on it, then Enter. */
function sortBy(inside: HTMLElement, name: string): void {
  const grid = inside.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
  if (grid === null) throw new Error("No grid.");
  grid.focus();
  fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
  for (let step = 0; step < COLUMNS.length && headingFocused() !== name; step++) {
    fireEvent.keyDown(grid, { key: "ArrowRight" });
  }
  expect(headingFocused()).toBe(name);
  fireEvent.keyDown(grid, { key: "Enter" });
}

/** The order a heading of the table in `inside` shows. */
function sortShown(inside: HTMLElement, name: string): string | null {
  const heading = [...inside.querySelectorAll("[role=columnheader]")].find(
    (each) => each.querySelector(".hg-title")?.textContent === name,
  );
  return heading?.getAttribute("aria-sort") ?? null;
}

/** The groups a table in `inside` shows open, by their first cell's text. */
const groupsOpen = (inside: HTMLElement): string[] =>
  [...inside.querySelectorAll<HTMLElement>("[role=row][aria-expanded=true]")].map(
    (row) => (row.textContent ?? "").split(" (")[0] ?? "",
  );

/** The groups a table in `inside` shows, by their first cell's text, in order. */
const groupsOf = (inside: HTMLElement): string[] =>
  [...inside.querySelectorAll<HTMLElement>("[role=row][aria-expanded]")].map(
    (row) => (row.textContent ?? "").split(" (")[0] ?? "",
  );

/** The groups whose rows a grouped table in `inside` shows, by their value, each once. */
const groupedRowsOf = (inside: HTMLElement): string[] => [
  ...new Set(
    [...inside.querySelectorAll("[role=row][aria-rowindex]:not([aria-expanded]):not([data-state])")]
      .map((row) => row.querySelector("[role=gridcell]")?.textContent ?? "")
      .filter((value) => value !== ""),
  ),
];

/** A group's row in `inside`, by its value. */
function groupRow(inside: HTMLElement, value: string): HTMLElement {
  const found = [...inside.querySelectorAll<HTMLElement>("[role=row][aria-expanded]")].find((row) =>
    row.textContent?.startsWith(`${value} (`),
  );
  if (found === undefined) throw new Error(`No group ${value}.`);
  return found;
}

/** Opens or closes a group by its toggle. */
function toggleGroup(inside: HTMLElement, value: string): void {
  const toggle = groupRow(inside, value).querySelector<HTMLElement>(".hg-toggle");
  if (toggle === null) throw new Error("The group has no toggle.");
  fireEvent.click(toggle);
}

/** Opens the card large from its menu. */
async function expandCard(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  const region = await card();
  await user.click(within(region).getByRole("button", { name: "Options for Every order" }));
  await user.click(
    within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Expand" }),
  );
  return screen.findByRole("dialog", { name: "Every order" });
}

/** Scrolls a table down past `rows` rows, whatever a row's height. */
function scrollPast(grid: HTMLElement, rows: number): void {
  const scroller = grid.querySelector<HTMLElement>(".hg-scroller");
  if (scroller === null) throw new Error("No scroller.");
  scroller.scrollTop = rows * 40;
  fireEvent.scroll(scroller);
}

/** Scrolls a table down until a row past `rows` is read. */
async function readTo(grid: HTMLElement, rows: number): Promise<void> {
  scrollPast(grid, rows);
  await waitFor(() => {
    const ids = [...grid.querySelectorAll("[role=row]:not([data-state])")].map((row) =>
      Number(row.querySelector("[role=gridcell]")?.textContent?.replace(/\D/g, "") ?? 0),
    );
    expect(Math.max(0, ...ids)).toBeGreaterThan(2_000);
  });
}

describe("a dashboard card's table the row limit cut", () => {
  useBoxes(1200, 800);

  it("expands the card's loaded pivot and refreshes both views once", async () => {
    const { api, windows } = pivotShop();
    const { router } = openDashboard(api);
    const region = await card();
    await waitFor(() =>
      expect(windows.asked.filter((a) => a.window.part === "pivot")).toHaveLength(2),
    );
    await within(region).findByText(/3,000 rows/);
    const before = windows.asked.length;
    windows.rows.push({ id: 3001, status: "Paid", amount: 10 });
    const dialog = await expandCard(userEvent.setup());
    await within(dialog).findByText(/Opened/);
    expect(windows.asked).toHaveLength(before);
    expect(dialog.textContent).toContain("3,000 rows");
    expect(dialog.querySelector("[role=gridcell]")?.textContent).toBe("1");
    fireEvent.click(within(cardGrid(dialog)).getByRole("button", { name: "Refresh" }));
    await within(dialog).findByText(/3,001 rows/);
    await act(() => router.history.back());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Every order" })).toBeNull());
    await within(region).findByText(/3,001 rows/);
    expect(cardGrid(region).querySelector("[role=gridcell]")?.textContent).toBe("1");
    expect(windows.asked.slice(before).filter((a) => a.window.part === "totals")).toHaveLength(1);
  });

  it("counts a lost heading once for the card and its expanded view, and draws the first rows in both once the retry loses one", async () => {
    const { api, windows } = pivotShop();
    const relabel = (status: string) => {
      windows.rows = windows.rows.map((row) =>
        Number(row.id) % 3 === 1 ? { ...row, status } : row,
      );
    };
    let changing = false;
    const read = windows.answer.bind(windows);
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      const value = read(ask, target);
      if (changing && ask.window.part === "across") relabel("Always another");
      return value;
    });
    openDashboard(api);
    const region = await card();
    await waitFor(() =>
      expect(windows.asked.filter((a) => a.window.part === "pivot")).toHaveLength(2),
    );
    const dialog = await expandCard(userEvent.setup());
    await within(dialog).findByText(/3,000 rows/);
    relabel("Held");
    const grid = within(dialog).getByRole("grid");
    grid.focus();
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    const notice = await within(dialog).findByText("These rows are out of date.", {
      selector: ".hg-status-text",
    });
    // Both views show the one reading, which one heading ended: neither gives the rest up, however
    // often the grid is heard from afterwards.
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
    for (const view of [region, dialog]) {
      expect(view.querySelector(".viz-reading")).not.toBeNull();
      expect(view.textContent).not.toMatch(/The other rows could not be read/);
    }
    changing = true;
    const before = windows.asked.length;
    const refresh = notice.closest(".hg-status")?.querySelector("button");
    if (!refresh) throw new Error("No Refresh.");
    fireEvent.click(refresh);
    await within(dialog).findByText(/The other rows could not be read this time\./, {
      selector: ".viz__notice",
    });
    await waitFor(() => {
      for (const view of [region, dialog]) {
        expect(view.querySelector(".viz-reading")).toBeNull();
        expect(view.querySelector("[role=gridcell]")?.textContent).toBe("1");
      }
    });
    expect(windows.asked.slice(before).map((a) => a.window.part)).toEqual([
      "across",
      "totals",
      "pivot",
    ]);
  });

  it("draws the first rows in the card and its expanded view where a page of the pivot is too large, and asks once for each answer since", async () => {
    const { api, windows } = pivotShop();
    openDashboard(api);
    const region = await card();
    await waitFor(() =>
      expect(windows.asked.filter((a) => a.window.part === "pivot")).toHaveLength(2),
    );
    const user = userEvent.setup();
    const dialog = await expandCard(user);
    await within(dialog).findByText(/3,000 rows/);
    // A place in the rows is part of the statement too.
    windows.cells = 2;
    const grid = within(dialog).getByRole("grid");
    grid.focus();
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowUp" });
    const large = /^Showing the first 2,000 rows\. This pivot is too large for the database\./;
    await within(dialog).findByText(large, { selector: ".viz__notice" });
    await waitFor(() => {
      for (const view of [region, dialog]) {
        expect(view.querySelector(".viz-reading")).toBeNull();
        expect(view.querySelector("[role=gridcell]")?.textContent).toBe("1");
        expect(view.querySelector(".viz__notice")?.textContent).toMatch(large);
      }
    });
    // One of the two asked, and neither asks again of this answer.
    const refused = api.windowCalls.length;
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Every order" })).toBeNull());
    expect(api.windowCalls).toHaveLength(refused);
    const refresh = () => user.click(screen.getByRole("button", { name: "Refresh" }));
    const openings = () =>
      api.windowCalls.slice(refused).filter(({ body }) => windowAsk(body).window.part === "across");
    // As large as before: its size is asked for once, and it is bounded again.
    await refresh();
    await waitFor(() => expect(openings()).toHaveLength(1));
    await waitFor(() => expect(region.querySelector(".viz__notice")?.textContent).toMatch(large));
    expect(region.querySelector(".viz-reading")).toBeNull();
    // The source shrinks to two headings, which fit: every group is read again.
    windows.rows = windows.rows.map((row) =>
      row.status === "Refunded" ? { ...row, status: "Paid" } : row,
    );
    await refresh();
    await within(region).findByText(/3,000 rows/);
    expect(openings()).toHaveLength(2);
    expect(region.querySelector(".viz-reading")).not.toBeNull();
    expect(region.textContent).not.toMatch(/too large/);
  });

  // Six values under 170 headings are 1,020 columns, and under 171 they are 1,026: a grid takes 1,024.
  it.each([
    { answer: "a whole answer", cut: false },
    { answer: "the rows of one too large to read on", cut: true },
  ])(
    "draws $answer as a pivot in the card and its expanded view up to the columns a grid takes, and past them as a table that says why",
    async ({ cut }) => {
      const limit = cut ? /^Showing the first 2,000 rows\. This pivot is too large/ : null;
      const wide =
        "Too many columns for a pivot, so its rows are shown as a table. Choose fewer values or filter “Status”.";
      for (const headings of [170, 171]) {
        const { api, windows } = widePivotShop(headings, cut);
        if (cut) windows.cells = 6;
        const { unmount } = openDashboard(api);
        const region = await card();
        if (limit && headings === 170)
          await within(region).findByText(limit, { selector: ".viz__notice" });
        if (headings === 171) await within(region).findByText(wide, { selector: ".viz__notice" });
        const dialog = await expandCard(userEvent.setup());
        await waitFor(() => expect(dialog.querySelector("[role=gridcell]")).not.toBeNull());
        for (const view of [region, dialog]) {
          expect(view.textContent).not.toMatch(/could not draw/i);
          expect(view.querySelector(".viz-reading")).toBeNull();
          const headers = [...view.querySelectorAll("[role=columnheader]")].map(
            (header) => header.textContent ?? "",
          );
          const cells = [...view.querySelectorAll("[role=gridcell]")]
            .slice(0, 3)
            .map((cell) => cell.textContent);
          const notice = view.querySelector(".viz__notice")?.textContent ?? null;
          if (headings === 170) {
            expect(view.querySelector("[data-kind=pivot]")).not.toBeNull();
            expect(headers.some((text) => text.includes("Status 1"))).toBe(true);
            if (limit) expect(notice).toMatch(limit);
            else expect(notice).toBeNull();
          } else {
            expect(view.querySelector("[data-kind=pivot]")).toBeNull();
            expect(headers.slice(0, 3)).toEqual(["ID", "Status", "Amount 1"]);
            expect(cells).toEqual(["1", "Status 1", "1"]);
            expect(notice).toBe(wide);
            // The first rows, and why there are no others, are said after it.
            if (limit) expect(view.textContent).toMatch(/too large for the database/);
          }
        }
        unmount();
      }
    },
  );

  it("reads a pivot on whose first rows alone are too wide for a grid", async () => {
    const { api } = widePivotShop(171, true);
    openDashboard(api);
    const region = await card();
    await within(region).findByText(/3,000 rows/);
    expect(region.querySelector(".viz-reading")).not.toBeNull();
    expect(region.textContent).not.toMatch(/Too many columns/);
  });

  it.each([
    { what: "table", made: () => shop() },
    { what: "pivot", made: pivotShop },
  ])(
    "takes a cell's title away as its words change, in a $what that reads on",
    async ({ made }) => {
      openDashboard(made().api);
      const region = await card();
      const cell = await waitFor(() => {
        const found = cardGrid(region).querySelector<HTMLElement>("[role=gridcell]");
        if (!found?.textContent) throw new Error("No cell read yet.");
        return found;
      });
      Object.defineProperty(cell, "scrollWidth", { configurable: true, value: 330 });
      Object.defineProperty(cell, "clientWidth", { configurable: true, value: 100 });
      await titleGoesWithTheWords(cell);
    },
  );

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
    // Read on past the 2,000 rows the run kept, every row shown is Paid.
    const grid = expanded.querySelector<HTMLElement>(".viz-reading");
    if (grid === null) throw new Error("No table that reads on.");
    await readTo(grid, 2_500);
    expect(new Set(statusesShown(grid))).toEqual(new Set(["Paid"]));
  });

  it("shows the rows of the filter's value now, not a window that answers late for the value before", async () => {
    const { api, windows } = shop();
    const { router } = openDashboard(api, `/dashboard/${DASHBOARD_ID}?status=Paid`);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const grid = region.querySelector<HTMLElement>(".viz-reading");
    if (grid === null) throw new Error("No table that reads on.");
    await waitFor(() => expect(statusesShown(grid)).not.toHaveLength(0));
    // A window of Paid's rows waits, asked by a scroll past what the run kept.
    const release = windows.hold();
    const asked = api.windowCalls.length;
    scrollPast(grid, 1_500);
    await waitFor(() => expect(api.windowCalls.length).toBeGreaterThan(asked));
    // The filter changes to Shipped: a new answer, read on in a reading of Shipped's rows.
    await act(() =>
      router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { status: "Shipped" },
      }),
    );
    await waitFor(() => expect(api.runs.at(-1)?.parameters).toEqual({ status: "Shipped" }));
    await waitFor(() =>
      expect(new Set(statusesShown(cardGrid(region)))).toEqual(new Set(["Shipped"])),
    );
    // Paid's window answers late: nothing of it shows.
    release();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(new Set(statusesShown(cardGrid(region)))).toEqual(new Set(["Shipped"]));
    await readTo(cardGrid(region), 2_500);
    expect(new Set(statusesShown(cardGrid(region)))).toEqual(new Set(["Shipped"]));
  });

  it("takes the rows it read away once a window is refused as the card's run would be, in the card and opened large", async () => {
    const user = userEvent.setup();
    const { api } = shop();
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const large = await expandCard(user);
    await waitFor(() => expect(large.textContent).toContain("1Paid"));
    const runs = api.runs.length;
    // The person may no longer read the question's data: its run would be refused, and so is
    // the next window. Nothing asks again until the person does.
    api.answer = () => ({ code: "forbidden", message: "You do not have access to this data." });
    scrollPast(cardGrid(large), 2_500);
    for (const place of [region, large]) {
      await waitFor(() =>
        expect(place.textContent).toContain(
          "You don't have access to the data this question reads",
        ),
      );
      expect(place.querySelector("[role=grid]")).toBeNull();
    }
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(api.runs).toHaveLength(runs);
  });

  it("keeps its rows where a window failed for something else, and offers it again", async () => {
    const { api } = shop();
    openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    api.answer = () => ({ code: "query-timeout", message: "The database took too long." });
    scrollPast(cardGrid(region), 2_500);
    await waitFor(() =>
      expect(region.querySelector(".hg-status-text")?.textContent).toContain(
        "Some rows could not be read.",
      ),
    );
    expect(cardGrid(region)).not.toBeNull();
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

  it("keeps the sort a person gave the card opened large, back from it, under another filter's value, and in its file", async () => {
    const { api, windows } = shop();
    const { router } = openDashboard(api);
    const region = await card();
    await waitFor(() => expect(region.textContent).toContain("1Paid"));
    const statusUp = [{ column: "status", direction: "asc" }];
    const statusDown = [{ column: "status", direction: "desc" }];
    sortBy(cardGrid(region), "Status");
    await waitFor(() => expect(windows.asked.at(-1)?.view.sort).toEqual(statusUp));
    await waitFor(() => expect(sortShown(region, "Status")).toBe("ascending"));

    // Opened large: its table reads in the card's order, and says so on its heading.
    const user = userEvent.setup();
    const asked = windows.asked.length;
    const dialog = await expandCard(user);
    await waitFor(() => expect(dialog.querySelector(".viz-reading")).not.toBeNull());
    await waitFor(() => expect(sortShown(dialog, "Status")).toBe("ascending"));
    await waitFor(() => expect(windows.asked.length).toBeGreaterThan(asked));
    expect(windows.asked.slice(asked).every((ask) => sameJson(ask.view.sort, statusUp))).toBe(true);
    // Sorted the other way there, its file is in that order.
    sortBy(cardGrid(dialog), "Status");
    await waitFor(() => expect(sortShown(dialog, "Status")).toBe("descending"));
    await user.click(within(dialog).getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("menuitem", { name: "CSV" }));
    await waitFor(() => expect(api.callsTo("POST", /\/download$/)).toHaveLength(1));
    expect(api.callsTo("POST", /\/download$/)[0]?.body).toMatchObject({ sort: statusDown });

    // Back from it, the card shows that order, and reads in it.
    await act(() => router.history.back());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Every order" })).toBeNull());
    await waitFor(() => expect(sortShown(region, "Status")).toBe("descending"));
    await waitFor(() => expect(windows.asked.at(-1)?.view.sort).toEqual(statusDown));
    expect(statusesShown(cardGrid(region))[0]).toBe("Shipped");

    // Under another value of the filter, a new reading in the same order.
    await act(() =>
      router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { status: "Refunded" },
      }),
    );
    await waitFor(() =>
      expect(
        api.windowCalls.some(
          (call) =>
            sameJson(call.body?.parameters, { status: "Refunded" }) &&
            call.body?.reading === null &&
            sameJson((call.body?.view as { sort?: unknown } | undefined)?.sort, statusDown),
        ),
      ).toBe(true),
    );
    await waitFor(() => expect(sortShown(cardGrid(region), "Status")).toBe("descending"));
    // Its file too, from the card's own menu.
    await user.click(within(region).getByRole("button", { name: "Options for Every order" }));
    await user.click(
      within(await screen.findByRole("menu")).getByRole("menuitem", { name: "CSV" }),
    );
    await waitFor(() => expect(api.callsTo("POST", /\/download$/)).toHaveLength(2));
    expect(api.callsTo("POST", /\/download$/)[1]?.body).toMatchObject({
      parameters: { status: "Refunded" },
      sort: statusDown,
    });
  });

  it("counts the grid's rows while a group's list grows, then gives the exact length", async () => {
    const { api, windows } = shop({ groupBy: ["status"] });
    windows.maxSkip = 1_000;
    windows.estimate = ROWS.length;
    openDashboard(api);
    const region = await card();
    const grid = await within(region).findByRole("treegrid");
    const description = () =>
      (grid.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    const says = (words: string, rows: number) => {
      expect(region.querySelector(".viz__notice")?.textContent).toContain(words);
      expect(grid.getAttribute("aria-rowcount")).toBe(String(rows));
      expect(region.querySelector("[data-state=refused]")).toBeNull();
    };
    await waitFor(() => says("3 rows", 4));
    toggleGroup(region, "Shipped");
    // The group's two blocks read and one jump, with three group headers.
    await waitFor(() => says("About 2 thousand rows", -1));
    expect(description()).toContain("About 2 thousand rows");
    grid.focus();
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    await waitFor(() => says("About 3 thousand rows", -1));
    expect(description()).toContain("About 3 thousand rows");
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    await waitFor(() => says("3,003 rows", 3_004));
    expect(description()).not.toContain("About");
    expect(groupedRowsOf(region)).toEqual(["Shipped"]);
  });

  it("keeps the groups a person opened on a card opened large, back from it, and under another filter's value", async () => {
    const { api } = shop({ groupBy: ["status"] });
    const { router } = openDashboard(api);
    const region = await card();
    await waitFor(() =>
      expect(region.querySelectorAll("[role=row][aria-expanded]")).toHaveLength(3),
    );
    toggleGroup(region, "Paid");
    await waitFor(() => expect(groupsOpen(region)).toEqual(["Paid"]));

    // Opened large, the same group is open; there one closes and another opens.
    const user = userEvent.setup();
    const dialog = await expandCard(user);
    await waitFor(() => expect(groupsOpen(dialog)).toEqual(["Paid"]));
    toggleGroup(dialog, "Paid");
    toggleGroup(dialog, "Shipped");
    await waitFor(() => expect(groupsOpen(dialog)).toEqual(["Shipped"]));

    // Back from it, the card shows the groups as they were left.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(groupsOpen(region)).toEqual(["Shipped"]));

    // Under another value of the filter that keeps that group, it is still open.
    await act(() =>
      router.navigate({
        to: "/dashboard/$id",
        params: { id: DASHBOARD_ID },
        search: { status: "Shipped" },
      }),
    );
    await waitFor(() => expect(api.runs.at(-1)?.parameters).toEqual({ status: "Shipped" }));
    await waitFor(() =>
      expect(region.querySelectorAll("[role=row][aria-expanded]")).toHaveLength(1),
    );
    await waitFor(() => expect(groupsOpen(region)).toEqual(["Shipped"]));
  });

  it.each(["toggle", "keyboard"])(
    "keeps a group opened by %s far down a card when opened large and back",
    async (how) => {
      // Three groups of 22,000 rows: with the first open, the second's row is past row 22,000.
      const many = Array.from({ length: 66_000 }, (_, index) => ({
        id: index + 1,
        status: STATUSES[index % 3] ?? null,
      }));
      const { api } = shop({ groupBy: ["status"] }, many);
      openDashboard(api);
      const region = await card();
      await waitFor(() =>
        expect(region.querySelectorAll("[role=row][aria-expanded]")).toHaveLength(3),
      );
      const [first, second] = groupsOf(region);
      if (first === undefined || second === undefined) throw new Error("Fewer than two groups.");
      toggleGroup(region, first);
      await waitFor(() => expect(groupsOpen(region)).toEqual([first]));
      scrollPast(cardGrid(region), 22_000);
      await waitFor(() => groupRow(region, second));
      if (how === "toggle") toggleGroup(region, second);
      else {
        // The last row is the third group. Up goes to the second, Right opens it.
        const grid = within(region).getByRole("treegrid");
        grid.focus();
        fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
        fireEvent.keyDown(grid, { key: "ArrowUp" });
        fireEvent.keyDown(grid, { key: "Home" });
        fireEvent.keyDown(grid, { key: "ArrowRight" });
      }
      await waitFor(() => expect(groupsOpen(region)).toContain(second));

      // Opened large, both are open: the first at its top, the second as far down.
      const user = userEvent.setup();
      const dialog = await expandCard(user);
      await waitFor(() => expect(groupsOpen(dialog)).toEqual([first]));
      // Rows of a group show only where it is open.
      scrollPast(cardGrid(dialog), 22_000);
      await waitFor(() => expect(groupedRowsOf(dialog)).toContain(second));

      // Back from it, the card has both open still.
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      scrollPast(cardGrid(region), 22_000);
      await waitFor(() => expect(groupedRowsOf(region)).toContain(second));
    },
  );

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
