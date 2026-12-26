import {
  call,
  col,
  lit,
  NoviError,
  pivotColumns,
  type ResultColumn,
  type ResultSet,
  type TableMetadata,
} from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressOf, tableKey } from "../../src/api/index.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { windowAsk } from "../windows.ts";
import { DATASOURCE, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A table the row limit cut reads on: its rows are read a window at a
 * time through the question's window route, in the order the headers
 * show, and the line under it says how many rows and since when. A
 * header sorts through the question where the page edits it, and through
 * the table where it only shows it. What went wrong is said once, by the
 * grid's notice under its rows, and announced once: a reading that ended,
 * with Refresh; a part that failed and why, with Retry; a window the data
 * source cannot reach. A window nobody waits for is stopped, and one that
 * answers late for a reading the table left is not shown.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  // The browser is handed a file through an object URL.
  URL.createObjectURL = vi.fn(() => "blob:novi");
  URL.revokeObjectURL = vi.fn();
});

const ID = "0193b000-0000-7000-8000-00000000b501";
const LIMIT = 2_000;
const ROWS = 3_000;
const STATUSES = ["Paid", "Shipped", "Refunded"];

const COLUMNS: ResultColumn[] = [
  column("id", "ID", "breakout", "integer", { schema: null, table: "orders", column: "id" }),
  column("status", "Status", "breakout", "string", {
    schema: null,
    table: "orders",
    column: "status",
  }),
];

/** Every order: the id, and a status taking turns. */
const ALL = Array.from({ length: ROWS }, (_, index) => ({
  id: index + 1,
  status: STATUSES[index % 3] ?? null,
}));

/** The answer the row limit cut: its first rows, and what the server says of reading on. */
function cut(readsOn: ResultSet["readsOn"]): ResultSet {
  return {
    ...resultOf(
      COLUMNS,
      ALL.slice(0, LIMIT).map((row) => [row.id, row.status ?? ""]),
    ),
    truncated: true,
    readsOn,
  };
}

/** Orders as a table, saved; a run is cut at the limit, and windows read every order. */
function shop(readsOn: ResultSet["readsOn"] = true, viewOnly = false) {
  const api = new FakeQuestionApi();
  const seeOnly = (table: TableMetadata): TableMetadata => ({
    ...table,
    access: { level: "view", rowsLimited: false },
  });
  api.tables = [viewOnly ? seeOnly(orders) : orders];
  api.questions.set(ID, {
    ...savedQuestion(ID, "Every order", ordersQuery()),
    visualization: { type: "table", settings: {} },
  });
  api.answer = () => cut(readsOn);
  const windows = new WindowsFixture({ columns: COLUMNS, rows: ALL, estimate: ROWS });
  api.windows = windows;
  return { api, windows };
}

const answerRegion = () => screen.findByRole("region", { name: "Answer" });

/** The ids of the grid's rows in view, once some are read. */
async function idsShown(): Promise<string[]> {
  const answer = await answerRegion();
  return waitFor(() => {
    const ids = [...answer.querySelectorAll("[role=row]")]
      .map((row) => row.querySelector("[role=gridcell]")?.textContent ?? "")
      .filter((text) => /^\d/.test(text));
    if (ids.length === 0) throw new Error("No rows read yet.");
    return ids;
  });
}

/** The line under the table. */
async function lineSays(pattern: RegExp): Promise<HTMLElement> {
  const answer = await answerRegion();
  return within(answer).findByText(pattern);
}

/** The grid's notice under its rows, once it shows: its words, and its button. */
async function noticeShown(): Promise<{ words: string; button: HTMLElement | null }> {
  const answer = await answerRegion();
  return waitFor(() => {
    const notice = answer.querySelector<HTMLElement>(".hg-status");
    if (notice === null || notice.hidden) throw new Error("No notice yet.");
    const button = notice.querySelector("button");
    return {
      words: (notice.querySelector(".hg-status-text")?.textContent ?? "").trim(),
      button: button === null || button.hidden ? null : button,
    };
  });
}

const listening: MutationObserver[] = [];

afterEach(() => {
  for (const observer of listening.splice(0)) observer.disconnect();
});

/** What grids announce through their live regions from now on, in order. */
function announcements(): string[] {
  const said: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target;
      if (!(target instanceof HTMLElement) || !target.matches(".herceg-grid [aria-live]")) continue;
      const text = [...record.addedNodes].map((node) => node.textContent ?? "").join("");
      if (text.trim() !== "") said.push(text.trim());
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  listening.push(observer);
  return said;
}

/** The elements in `within` whose text matches, as the page shows them: announcements left out. */
const shown = (inside: HTMLElement, pattern: RegExp): HTMLElement[] =>
  within(inside)
    .queryAllByText(pattern)
    .filter((element) => element.closest("[aria-live]") === null);

/** The first cell of the grid's rows that were not read. */
async function unreadRows(): Promise<string[]> {
  const answer = await answerRegion();
  return [
    ...answer.querySelectorAll("[role=row][data-state=failed], [role=row][data-state=refused]"),
  ].map((row) => row.querySelector("[role=gridcell]")?.textContent ?? "");
}

function header(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>("[role=columnheader]")].find((element) =>
    element.textContent?.startsWith(name),
  );
  if (!found) throw new Error(`No header ${name}.`);
  return found;
}

/** The heading that has the page's focus, by its name; null where no heading has it. */
function headingFocused(): string | null {
  const heading = document.activeElement?.closest("[role=columnheader]");
  return heading?.querySelector(".hg-title")?.textContent ?? null;
}

/** Sorts by a heading from the keyboard: the grid's focus on it, then Enter. */
async function sortByKeyboard(name: string): Promise<void> {
  const answer = await answerRegion();
  const grid = answer.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
  if (grid === null) throw new Error("No grid.");
  grid.focus();
  // The first heading, then along the headings to the one named.
  fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
  for (let step = 0; step < COLUMNS.length && headingFocused() !== name; step++) {
    fireEvent.keyDown(grid, { key: "ArrowRight" });
  }
  expect(headingFocused()).toBe(name);
  fireEvent.keyDown(grid, { key: "Enter" });
}

const press = (element: HTMLElement) => {
  const at = { button: 0, clientX: 10, clientY: 10 };
  fireEvent.pointerDown(element, at);
  fireEvent.pointerUp(element, at);
  fireEvent.click(element, at);
};

/** The lines of the last file the page handed the browser. */
async function savedFile(): Promise<string[]> {
  const handed = await waitFor(() => {
    const file = vi.mocked(URL.createObjectURL).mock.calls.at(-1)?.[0];
    if (!(file instanceof Blob)) throw new Error("No file handed to the browser yet.");
    return file;
  });
  return (await handed.text()).split(/\r?\n/).filter((line) => line !== "");
}

/** Downloads the answer's rows from its Download menu, as CSV. */
async function downloadCsv(): Promise<void> {
  const user = userEvent.setup();
  const answer = await answerRegion();
  await user.click(within(answer).getByRole("button", { name: "Download" }));
  await user.click(await screen.findByRole("menuitem", { name: "CSV" }));
}

describe("a table the row limit cut", () => {
  useBoxes(1200, 800);

  it("reads its rows a window at a time from the saved question, and says how many and since when", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(api.windowCalls[0]).toMatchObject({
      path: `/api/v1/questions/${ID}/window`,
      body: {
        revision: 1,
        reading: null,
        view: { version: 1, sort: [] },
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 512 },
      },
    });
    // The block after it, read on from where the first ended, in the same reading.
    await waitFor(() => expect(windows.asked.length).toBeGreaterThanOrEqual(2));
    expect(windows.asked[1]?.window).toMatchObject({ part: "rows", skip: 0, limit: 512 });
    expect(windows.asked[1]?.placeAt).toBe(512);
    expect(windows.asked[1]?.readingId).toBe(windows.asked[0]?.readingId);
    // Its own line says how many rows and since when; the answer's line about the cut gives way.
    const line = await lineSays(/About 3 thousand rows · Opened/);
    expect(line.closest("[role=note]")?.textContent).toContain("Refresh");
    const answer = await answerRegion();
    expect(within(answer).queryByText(/^Showing the first/)).toBeNull();
    expect(within(answer).queryByText(/^Ran /)).toBeNull();
  });

  it("totals every row in the database, not the rows the run kept", async () => {
    const amount: ResultColumn = {
      ...column("amount", "Amount", "breakout", "float", {
        schema: null,
        table: "orders",
        column: "amount",
      }),
      kind: "raw",
      role: "measure",
    };
    const columns = [...COLUMNS, amount];
    const rows = ALL.map((row) => ({ ...row, amount: row.id }));
    const api = new FakeQuestionApi();
    api.tables = [orders];
    api.questions.set(ID, {
      ...savedQuestion(ID, "Every order", ordersQuery()),
      visualization: { type: "table", settings: { totals: true } },
    });
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, LIMIT).map((row) => [row.id, row.status ?? "", row.amount]),
      ),
      truncated: true,
      readsOn: true,
    });
    const windows = new WindowsFixture({ columns, rows, estimate: ROWS });
    api.windows = windows;
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    // 1 + 2 + … + 3,000 over every order, where the 2,000 the run kept add up to 2,001,000.
    const answer = await answerRegion();
    await waitFor(() => expect(answer.textContent).toContain("4,501,500"));
    expect(answer.textContent).not.toContain("2,001,000");
    const totals = windows.asked.find((ask) => ask.window.part === "totals");
    expect(totals?.view.totals).toEqual([
      { name: "amount", of: { kind: "column", function: "sum", column: "amount" } },
    ]);
    expect(totals?.readingId).toBe(windows.asked[0]?.readingId);
  });

  it("reads a table opened from Browse data through the window route of the query composed", async () => {
    const { api } = shop();
    const browsed = new URLSearchParams(
      newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }),
    );
    openQuestion(api, `/question/new?${browsed}`);
    expect((await idsShown()).slice(0, 2)).toEqual(["1", "2"]);
    const sent = api.windowCalls[0];
    expect(sent?.path).toBe("/api/v1/queries/window");
    expect(sent?.body?.query).toMatchObject({
      type: "structured",
      source: { type: "table", table: "orders" },
    });
    expect(sent?.body).not.toHaveProperty("columns");
    await lineSays(/Opened/);
  });

  it("sorts by a header through the question where the page edits it", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const runs = api.runs.length;
    press(header("Status"));
    // A new run of the question sorted so, whose table reads on in the question's own order.
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    const sorted = api.runs.at(-1)?.query?.stages[0]?.orderBy;
    expect(sorted?.[0]).toMatchObject({ direction: "asc" });
    await waitFor(() =>
      expect(
        api.windowCalls.find((call) => call.path === "/api/v1/queries/window"),
        JSON.stringify(api.windowCalls.map((call) => call.path)),
      ).toMatchObject({ body: { view: { sort: [] }, reading: null } }),
    );
  });

  it("sorts by a header through the table where the person may only see the question, and downloads in that order", async () => {
    const { api, windows } = shop(true, true);
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    // Unsorted, the file is in the question's own order.
    await downloadCsv();
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]?.body).toEqual({ format: "csv", revision: 1 });
    expect((await savedFile()).slice(0, 4)).toEqual([
      "id,status",
      "1,Paid",
      "2,Shipped",
      "3,Refunded",
    ]);
    const runs = api.runs.length;
    press(header("Status"));
    const sorted = () => windows.asked.filter((ask) => ask.view.sort.length > 0);
    await waitFor(() =>
      expect(sorted()[0]?.view.sort).toEqual([{ column: "status", direction: "asc" }]),
    );
    // A new reading, in the database's order by Status; the question is not run again.
    expect(sorted()[0]?.reading).toBeNull();
    expect(sorted()[0]?.readingId).not.toBe(windows.asked[0]?.readingId);
    expect(api.runs.length).toBe(runs);
    await waitFor(async () => {
      const ids = await idsShown();
      const byStatus = [...ALL]
        .sort((a, b) => (a.status ?? "").localeCompare(b.status ?? "") || a.id - b.id)
        .slice(0, 3)
        .map((row) => String(row.id));
      expect(ids.slice(0, 3)).toEqual(byStatus);
    });
    // Its file is in the order on screen: every row, as the table reads them.
    const onScreen = (await idsShown()).slice(0, 3);
    await downloadCsv();
    await waitFor(() => expect(api.downloads).toHaveLength(2));
    expect(api.downloads[1]?.body).toEqual({
      format: "csv",
      revision: 1,
      sort: [{ column: "status", direction: "asc" }],
    });
    const lines = await savedFile();
    expect(lines).toHaveLength(ROWS + 1);
    expect(lines.slice(1, 4).map((line) => line.split(",")[0])).toEqual(onScreen);
    const statuses = lines.slice(1).map((line) => line.split(",")[1] ?? "");
    expect(statuses).toEqual([...statuses].sort((a, b) => a.localeCompare(b)));
  });

  it("stays the rows it holds where they come in no particular order, saying why, until a header sorts them", async () => {
    const reason =
      "These rows are in no particular order. Sort a column to read on: the database then sorts every row.";
    const { api, windows } = shop({ code: "no-order", message: reason }, true);
    openQuestion(api, `/question/${ID}`);
    const answer = await answerRegion();
    await waitFor(() =>
      expect(answer.querySelector(".viz__notice")?.textContent).toBe(
        `Showing the first 2,000 rows. ${reason}`,
      ),
    );
    expect(windows.asked).toHaveLength(0);
    press(header("ID"));
    // Sorted, it reads on in the database, in that order.
    await waitFor(() =>
      expect(windows.asked[0]?.view.sort).toEqual([{ column: "id", direction: "asc" }]),
    );
    await lineSays(/Opened/);
    expect(answer.querySelector(".viz__notice")?.textContent).toMatch(/^About 3 thousand rows/);
    // Its file is in that order too.
    await downloadCsv();
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]?.body).toMatchObject({ sort: [{ column: "id", direction: "asc" }] });
  });

  it("keeps the focus on a heading the keyboard sorted by, wherever the page answers the sort", async () => {
    // The page sorts the question: its answer is drawn anew, read on or not.
    const limited = { code: "limited", message: "This question keeps only some of its rows." };
    for (const readsOn of [true, limited] as const) {
      const { api } = shop(readsOn);
      const tab = openQuestion(api, `/question/${ID}`);
      await idsShown();
      const runs = api.runs.length;
      await sortByKeyboard("Status");
      await waitFor(() => expect(api.runs.length).toBe(runs + 1));
      await waitFor(() => expect(document.querySelector(".viz[data-busy]")).toBeNull());
      await waitFor(() => expect(headingFocused(), JSON.stringify(readsOn)).toBe("Status"));
      tab.unmount();
    }
    // Rows in no particular order: sorted, the table reads on in place of the rows it held.
    const reason =
      "These rows are in no particular order. Sort a column to read on: the database then sorts every row.";
    const { api, windows } = shop({ code: "no-order", message: reason }, true);
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    await sortByKeyboard("Status");
    await waitFor(() =>
      expect(windows.asked[0]?.view.sort).toEqual([{ column: "status", direction: "asc" }]),
    );
    await lineSays(/Opened/);
    await waitFor(() => expect(headingFocused()).toBe("Status"));
  });

  it("says why it cannot read on where the server says so, and reads nothing", async () => {
    const reason =
      "This question keeps only some of its rows, which can be different rows each time it runs, so the table cannot read on. Sort the question, or remove its limit.";
    const { api, windows } = shop({ code: "limited", message: reason }, true);
    openQuestion(api, `/question/${ID}`);
    const answer = await answerRegion();
    await waitFor(() =>
      expect(answer.querySelector(".viz__notice")?.textContent).toBe(
        `Showing the first 2,000 rows. ${reason}`,
      ),
    );
    press(header("ID"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(windows.asked).toHaveLength(0);
  });

  it("says a reading that ended is out of date once, and its Refresh reads it again past the cache", async () => {
    const { api, windows } = shop();
    const ended =
      "The data this table reads changed since it was read. Refresh the table to read it again.";
    windows.fail(new NoviError("conflict", ended, { details: { reading: "expired" } }));
    const said = announcements();
    openQuestion(api, `/question/${ID}`);
    const notice = await noticeShown();
    expect(notice.words).toBe("These rows are out of date.");
    expect(notice.button?.textContent).toBe("Refresh");
    expect(new Set(await unreadRows())).toEqual(new Set(["Unread"]));
    // The notice offers Refresh, so the line under the table does not offer it again.
    const answer = await answerRegion();
    expect(within(answer).getAllByRole("button", { name: "Refresh" })).toHaveLength(1);
    expect(answer.querySelector(".viz__footer")?.textContent).not.toMatch(/out of date/);
    // Announced once, as the notice says it.
    expect(said.filter((text) => /out of date|changed since/.test(text))).toEqual([
      "These rows are out of date.",
    ]);
    fireEvent.click(notice.button as HTMLElement);
    expect((await idsShown()).slice(0, 2)).toEqual(["1", "2"]);
    // A new reading, every window of it past the cache.
    const from = windows.asked.findIndex((ask) => ask.fresh);
    const after = windows.asked.slice(from);
    expect(from).toBeGreaterThanOrEqual(0);
    expect(after[0]?.reading).toBeNull();
    expect(after.every((ask) => ask.fresh && ask.readingId === after[0]?.readingId)).toBe(true);
    await lineSays(/Opened/);
    await waitFor(() => expect(answer.querySelector<HTMLElement>(".hg-status")?.hidden).toBe(true));
  });

  it("reads the question again on Refresh under the table, and its table past the cache", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const runs = api.runs.length;
    const asked = windows.asked.length;
    const footer = answer.querySelector<HTMLElement>(".viz__footer");
    if (footer === null) throw new Error("No line under the table.");
    fireEvent.click(within(footer).getByRole("button", { name: "Refresh" }));
    // The question runs again past the cache, and its new table reads past it too.
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    expect(api.runs.at(-1)).toMatchObject({ questionId: ID, fresh: true });
    await waitFor(() => expect(windows.asked.length).toBeGreaterThan(asked));
    const after = windows.asked.slice(asked);
    expect(after[0]?.reading).toBeNull();
    expect(after.every((ask) => ask.fresh)).toBe(true);
    expect((await idsShown()).slice(0, 2)).toEqual(["1", "2"]);
  });

  it("says a window lacking a column the table shows is out of date, and its Refresh draws the answer's columns now", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    // Status is hidden: the question's answer, and the windows read from now on, have the ids alone.
    const ids = COLUMNS.filter((each) => each.name === "id");
    windows.columns = ids;
    api.answer = () => ({
      ...resultOf(
        ids,
        ALL.slice(0, LIMIT).map((row) => [row.id]),
      ),
      truncated: true,
      readsOn: true,
    });
    const scroller = answer.querySelector<HTMLElement>(".hg-scroller");
    if (scroller === null) throw new Error("No scroller.");
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    const notice = await noticeShown();
    expect(notice.words).toBe("These rows are out of date.");
    // Never drawn as rows without a status.
    expect(shown(answer, /\(empty\)/)).toEqual([]);
    const runs = api.runs.length;
    fireEvent.click(notice.button as HTMLElement);
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    expect(api.runs.at(-1)?.fresh).toBe(true);
    await waitFor(() =>
      expect(
        [...answer.querySelectorAll("[role=columnheader]")].map((each) =>
          (each.textContent ?? "").replace(/[^A-Za-z ]/g, "").trim(),
        ),
      ).toEqual(["ID"]),
    );
    expect((await idsShown()).slice(0, 2)).toEqual(["1", "2"]);
  });

  it("says a window of a question saved since is out of date, and its Refresh reads the question as it is now", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const opened = api.questions.get(ID)?.revision ?? 0;
    api.saveAsSomeoneElse(ID, { name: "Every order, renamed" });
    const scroller = answer.querySelector<HTMLElement>(".hg-scroller");
    if (scroller === null) throw new Error("No scroller.");
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    const notice = await noticeShown();
    expect(notice.words).toBe("These rows are out of date.");
    expect(notice.button?.textContent).toBe("Refresh");
    fireEvent.click(notice.button as HTMLElement);
    // The question as it is now: a new reading of it, at the revision saved since.
    await waitFor(() =>
      expect(
        api.windowCalls.some(
          (call) => call.body?.revision === opened + 1 && call.body?.reading === null,
        ),
      ).toBe(true),
    );
    expect((await idsShown()).slice(0, 2)).toEqual(["1", "2"]);
    await waitFor(() => expect(answer.querySelector<HTMLElement>(".hg-status")?.hidden).toBe(true));
  });

  it("keeps the revision a draft was started from through a Refresh of its table", async () => {
    const { api } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const opened = api.questions.get(ID)?.revision ?? 0;
    // A sort through a header is a change of the question, unsaved; someone else saves it meanwhile.
    press(header("Status"));
    await waitFor(() =>
      expect(api.windowCalls.some((call) => call.path === "/api/v1/queries/window")).toBe(true),
    );
    api.saveAsSomeoneElse(ID, { name: "Every order, renamed" });
    const answer = await answerRegion();
    const footer = await waitFor(() => {
      const found = answer.querySelector<HTMLElement>(".viz__footer");
      if (found === null || within(found).queryByRole("button", { name: "Refresh" }) === null) {
        throw new Error("No Refresh under the table yet.");
      }
      return found;
    });
    const runs = api.runs.length;
    fireEvent.click(within(footer).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]).toMatchObject({ revision: opened });
    // The server refuses the draft's revision, and the page says so: nobody's change is lost.
    expect(
      await screen.findByRole("dialog", { name: "Someone else saved this question" }),
    ).toBeDefined();
    expect(api.questions.get(ID)).toMatchObject({
      name: "Every order, renamed",
      revision: opened + 1,
    });
  });

  it("says once why a part could not be read, its rows one word each, and Retry asks for it again", async () => {
    const { api, windows } = shop();
    const busy = "You already have 4 queries running.";
    windows.fail(new NoviError("rate-limited", busy));
    const said = announcements();
    openQuestion(api, `/question/${ID}`);
    const sentence = `Some rows could not be read. ${busy}`;
    await waitFor(async () => expect((await noticeShown()).words).toBe(sentence));
    const notice = await noticeShown();
    expect(notice.button?.textContent).toBe("Retry");
    expect(new Set(await unreadRows())).toEqual(new Set(["Unread"]));
    // Said by the notice alone: the line under the table says where the reading stands.
    const answer = await answerRegion();
    expect(shown(answer, /could not be read/)).toHaveLength(1);
    expect(said.filter((text) => text.includes(busy))).toEqual([sentence]);
    const calls = api.windowCalls.length;
    fireEvent.click(notice.button as HTMLElement);
    await idsShown();
    expect(api.windowCalls.length).toBeGreaterThan(calls);
    await waitFor(() => expect(answer.querySelector<HTMLElement>(".hg-status")?.hidden).toBe(true));
    expect(said.filter((text) => text.includes(busy))).toHaveLength(1);
  });

  it("stands on its bar for the rows a jump reaches, and says the table's own estimate", async () => {
    const { api, windows } = shop();
    windows.maxSkip = 1_000;
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    // The line and the grid's description say the table's estimate, not the bar's length.
    await lineSays(/^About 3 thousand rows · Opened/);
    const answer = await answerRegion();
    const scroller = answer.querySelector<HTMLElement>(".hg-scroller");
    const body = answer.querySelector<HTMLElement>(".hg-body");
    if (scroller === null || body === null) throw new Error("No grid.");
    const described = () =>
      (scroller.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
    await waitFor(() => expect(described()).toContain("About 3 thousand rows"));
    // A drag to the bar's end reads the rows there, past the first 2,000: none is refused.
    scroller.scrollTop = Number.parseFloat(body.style.height);
    fireEvent.scroll(scroller);
    await waitFor(async () =>
      expect(Math.max(...(await idsShown()).map(Number))).toBeGreaterThan(2_000),
    );
    expect(shown(answer, /past the last ones read/)).toHaveLength(0);
    expect(await unreadRows()).toEqual([]);
    expect(described()).toContain("About 3 thousand rows");
  });

  it("says once why the data source cannot reach a window, offering no Retry", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    await waitFor(() => expect(windows.asked.length).toBeGreaterThanOrEqual(2));
    const far =
      "The data source cannot reach these rows from the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.";
    windows.fail(new NoviError("invalid-request", far, { details: { reading: "too-far" } }));
    const said = announcements();
    const answer = await answerRegion();
    const grid = within(answer).getByRole("grid");
    grid.focus();
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    const notice = await noticeShown();
    expect(notice.words).toBe(far);
    expect(notice.button).toBeNull();
    expect(new Set(await unreadRows())).toEqual(new Set(["Unread"]));
    expect(shown(answer, /cannot reach these rows/)).toHaveLength(1);
    expect(said.filter((text) => text.includes(far))).toEqual([far]);
  });

  it("offers on a cell of a row read on what the bounded table's cell offers, from the row the window gave", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const grid = answer.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    // The last row, past the 2,000 the run kept: read on from the last place.
    grid.focus();
    await waitFor(() => {
      fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
      expect(answer.textContent).toContain("3000Refunded");
    });
    fireEvent.keyDown(grid, { key: "Home" });
    fireEvent.keyDown(grid, { key: "Enter" });
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(items).toContain("ID is 3,000");
    // Rows the table reads after the click change nothing of what its menu is about.
    windows.rows = windows.rows.map((row) => ({ ...row, id: Number(row.id) + 1 }));
    fireEvent.click(within(menu).getByRole("menuitem", { name: "ID is 3,000" }));
    await waitFor(() => expect(api.runs.at(-1)?.query?.stages[0]?.filters).toHaveLength(1));
    expect(api.runs.at(-1)?.query?.stages[0]?.filters?.[0]).toEqual(
      call("=", [col("id"), lit(3000)]),
    );
  });

  it("takes no clicks on rows out of date, and closes the menu a click opened when its reading ends", async () => {
    const { api, windows } = shop();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const grid = answer.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    // A menu on the first row's first cell.
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(await screen.findByRole("menu", { name: "Explore this value" })).toBeDefined();
    // The reading ends while the menu is open, and the next window says so: the menu goes. A
    // scroll asks for it, which leaves the focus in the menu.
    windows.expireAll();
    const scroller = answer.querySelector<HTMLElement>(".hg-scroller");
    if (scroller === null) throw new Error("No scroller.");
    // Past the first rows read, whatever a row's height: rows not read yet.
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    expect((await noticeShown()).words).toBe("These rows are out of date.");
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull(),
    );
    // Its rows act on nothing, from the keyboard or the pointer.
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    const cell = [...answer.querySelectorAll<HTMLElement>("[role=gridcell]")].find(
      (each) => each.textContent === "1",
    );
    if (cell === undefined) throw new Error("No cell of the first row.");
    press(cell);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull();
  });

  it("ends its reading once the person may no longer read it: its menu closes, its rows take no clicks, and Refresh reads the question again", async () => {
    const { api } = shop();
    const { queryClient } = openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const grid = answer.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(await screen.findByRole("menu", { name: "Explore this value" })).toBeDefined();
    // An administrator takes the person's access to the table away: the server refuses the next
    // window, as it refuses running the question.
    api.tables = [{ ...orders, access: { level: "none", rowsLimited: false } }];
    const scroller = answer.querySelector<HTMLElement>(".hg-scroller");
    if (scroller === null) throw new Error("No scroller.");
    scroller.scrollTop = 1_500 * 40;
    fireEvent.scroll(scroller);
    const notice = await noticeShown();
    expect(notice.words).toBe("These rows are out of date.");
    expect(notice.button?.textContent).toBe("Refresh");
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull(),
    );
    // The line under the table says why, in the server's words, and nothing offers Retry.
    await lineSays(/^You do not have access to the data this reads\. Ask an administrator/);
    expect(answer.querySelector(".viz__footer")?.textContent).not.toMatch(/Opened/);
    expect(within(answer).queryByRole("button", { name: "Retry" })).toBeNull();
    expect(queryClient.getQueryData(tableKey(addressOf(orders)))).toBeNull();
    // Its rows act on nothing, from the keyboard or the pointer.
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    const cell = [...answer.querySelectorAll<HTMLElement>("[role=gridcell]")].find(
      (each) => each.textContent === "1",
    );
    if (cell === undefined) throw new Error("No cell of the first row.");
    press(cell);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull();
    // Refresh reads the question again, which the server refuses: the page says so, with no rows.
    const runs = api.runs.length;
    fireEvent.click(notice.button as HTMLElement);
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    await waitFor(() => expect(document.querySelector(".viz-reading")).toBeNull());
    expect(
      await screen.findByText(/^You do not have access to the data this reads\./),
    ).toBeDefined();
  });

  it("keeps the columns where the person moved, widened, and hid them through Refresh", async () => {
    const amount = column("amount", "Amount", "breakout", "float", {
      schema: null,
      table: "orders",
      column: "amount",
    });
    const columns = [...COLUMNS, amount];
    const rows = ALL.map((row) => ({ ...row, amount: row.id / 4 }));
    const { api } = shop();
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, LIMIT).map((row) => [row.id, row.status ?? "", row.amount]),
      ),
      truncated: true,
      readsOn: true,
    });
    api.windows = new WindowsFixture({ columns, rows, estimate: ROWS });
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const grid = answer.querySelector<HTMLElement>("[role=grid],[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    /** The headings shown, in order, each with its width. */
    const headings = () =>
      [...answer.querySelectorAll<HTMLElement>("[role=columnheader]")].map(
        (heading) => `${heading.querySelector(".hg-title")?.textContent} ${heading.style.width}`,
      );
    const first = headings();
    // From the keyboard: ID moved after Status and widened twice, and Amount hidden from its menu.
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    expect(headingFocused()).toBe("ID");
    fireEvent.keyDown(grid, { key: "ArrowRight", shiftKey: true });
    fireEvent.keyDown(grid, { key: "ArrowRight", altKey: true });
    fireEvent.keyDown(grid, { key: "ArrowRight", altKey: true });
    fireEvent.keyDown(grid, { key: "ArrowRight" });
    expect(headingFocused()).toBe("Amount");
    fireEvent.keyDown(grid, { key: "ArrowDown", altKey: true });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Hide column" }));
    const left = await waitFor(() => {
      const now = headings();
      expect(now).toHaveLength(2);
      return now;
    });
    expect(left).not.toEqual(first.slice(0, 2));
    expect(left[0]?.startsWith("Status")).toBe(true);
    // Refresh reads the question again, and the table its rows: the columns stay as they were left.
    const runs = api.runs.length;
    const footer = answer.querySelector<HTMLElement>(".viz__footer");
    if (footer === null) throw new Error("No line under the table.");
    fireEvent.click(within(footer).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(api.runs.length).toBe(runs + 1));
    await lineSays(/Opened/);
    await waitFor(() =>
      expect(
        [...answer.querySelectorAll("[role=row] [role=gridcell]")].some((cell) =>
          STATUSES.includes(cell.textContent ?? ""),
        ),
      ).toBe(true),
    );
    expect(headings()).toEqual(left);
  });

  it("groups its rows in the database by the table's setting, and keeps a group open through Refresh", async () => {
    const amount: ResultColumn = {
      ...column("amount", "Amount", "breakout", "float", {
        schema: null,
        table: "orders",
        column: "amount",
      }),
      kind: "raw",
      role: "measure",
    };
    const columns = [...COLUMNS, amount];
    const rows = ALL.map((row) => ({ ...row, amount: row.id }));
    const api = new FakeQuestionApi();
    api.tables = [orders];
    api.questions.set(ID, {
      ...savedQuestion(ID, "Every order", ordersQuery()),
      visualization: { type: "table", settings: { totals: true, groupBy: ["status"] } },
    });
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, LIMIT).map((row) => [row.id, row.status ?? "", row.amount]),
      ),
      truncated: true,
      readsOn: true,
    });
    const windows = new WindowsFixture({ columns, rows, estimate: ROWS });
    api.windows = windows;
    openQuestion(api, `/question/${ID}`);
    const answer = await answerRegion();
    // The groups' rows, in the order shown, by the text of their first cell.
    const groupRows = () =>
      [...answer.querySelectorAll<HTMLElement>("[role=row][aria-expanded]")].sort(
        (a, b) => Number(a.getAttribute("aria-rowindex")) - Number(b.getAttribute("aria-rowindex")),
      );
    const named = (name: string) => {
      const found = groupRows().find((row) => row.textContent?.startsWith(`${name} (`));
      if (found === undefined) throw new Error(`No group ${name}.`);
      return found;
    };
    await waitFor(() => expect(groupRows()).toHaveLength(3));
    // Each says its value, in its column (drawn first), how many rows it holds of every order, and
    // their total.
    const sums = { Paid: "1,499,500", Shipped: "1,500,500", Refunded: "1,501,500" };
    for (const [status, sum] of Object.entries(sums)) {
      expect(named(status).textContent).toBe(`${status} (1,000)${sum}`);
    }
    const asked = windows.asked.find((ask) => ask.window.part === "groups");
    expect(asked?.view.groups).toMatchObject({
      by: [{ kind: "value", column: "status" }],
      aggregates: [{ name: "amount", of: { kind: "column", function: "sum", column: "amount" } }],
    });
    // Whether a window asked was for the rows of a group.
    const rowsOf = (ask: (typeof windows.asked)[number], group: string) =>
      ask.window.part === "rows" && ask.window.parent[0] === group;
    const [first, , last] = groupRows().map((row) => (row.textContent ?? "").split(" (")[0] ?? "");
    if (first === undefined || last === undefined) throw new Error("No groups.");

    // The last group opened by its toggle, the first by Enter.
    const toggle = named(last).querySelector<HTMLElement>(".hg-toggle");
    if (toggle === null) throw new Error("The group has no toggle.");
    fireEvent.click(toggle);
    await waitFor(() => expect(named(last).getAttribute("aria-expanded")).toBe("true"));
    const grid = answer.querySelector<HTMLElement>("[role=treegrid]");
    if (grid === null) throw new Error("No grid.");
    grid.focus();
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    fireEvent.keyDown(grid, { key: "ArrowDown" });
    fireEvent.keyDown(grid, { key: "Enter" });
    await waitFor(() => expect(named(first).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() => expect(windows.asked.some((ask) => rowsOf(ask, first))).toBe(true));
    // A large group's rows read on as the table's do: its last row, past its first window.
    const lastId = String(rows.filter((row) => row.status === last).at(-1)?.id);
    // Control End goes to the totals row, and Up to the last row above it. Pressed between
    // waits: each press redraws the grid, which a waitFor callback would hear at once.
    const toLastRow = async () => {
      for (let turn = 0; turn < 100 && !answer.textContent?.includes(`${last}${lastId}`); turn++) {
        fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
        fireEvent.keyDown(grid, { key: "ArrowUp" });
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    await toLastRow();
    expect(answer.textContent).toContain(`${last}${lastId}`);
    // Its rows past the first window's: from a place the server gave, or skipped to from the start.
    expect(
      windows.asked.some(
        (ask) =>
          ask.window.part === "rows" &&
          ask.window.parent[0] === last &&
          ask.placeAt + ask.window.skip >= 512,
      ),
    ).toBe(true);

    // Refresh reads every part again past the cache, and what was open stays open.
    const line = await lineSays(/Opened/);
    const before = windows.asked.length;
    fireEvent.click(
      within(line.closest("[role=note]") as HTMLElement).getByRole("button", { name: "Refresh" }),
    );
    // The view stays where it was: the last group's last row, read again past the cache.
    await waitFor(() => {
      const again = windows.asked.slice(before);
      expect(again.some((ask) => ask.fresh && ask.window.part === "groups")).toBe(true);
      expect(again.some((ask) => ask.fresh && rowsOf(ask, last))).toBe(true);
    });
    expect(answer.textContent).toContain(`${last}${lastId}`);
    // Back at the top, the first group is still open, its rows read again past the cache.
    const firstId = String(rows.find((row) => row.status === first)?.id);
    fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
    await waitFor(() => expect(named(first).getAttribute("aria-expanded")).toBe("true"));
    await waitFor(() =>
      expect(answer.textContent).toContain(
        `${first} (1,000)${sums[first as keyof typeof sums]}${first}${firstId}`,
      ),
    );
    expect(windows.asked.slice(before).some((ask) => ask.fresh && rowsOf(ask, first))).toBe(true);
    await toLastRow();
    expect(answer.textContent).toContain(`${last}${lastId}`);
  });

  it("stops a window nobody waits for, and shows no answer that comes for a reading it left", async () => {
    const { api, windows } = shop(true, true);
    // The first reading's first window waits; the grid asks nothing more of it meanwhile.
    const first = [windows.hold()];
    const tab = openQuestion(api, `/question/${ID}`);
    await waitFor(() => expect(api.windowCalls).toHaveLength(1));
    const firstSignals = api.fetch.mock.calls
      .filter(([input]) => /\/window$/.test(String(input)))
      .map(([, init]) => init?.signal);
    // Sorted while they wait: the table reads anew, and that answers first.
    press(header("Status"));
    await waitFor(() => expect(windows.asked.length).toBeGreaterThanOrEqual(1));
    expect(windows.asked.every((ask) => ask.view.sort.length === 1)).toBe(true);
    // The first reading's windows are no one's now: stopped.
    await waitFor(() => expect(firstSignals.every((signal) => signal?.aborted)).toBe(true));
    for (const release of first) release();
    const byStatus = [...ALL]
      .sort((a, b) => (a.status ?? "").localeCompare(b.status ?? "") || a.id - b.id)
      .slice(0, 3)
      .map((row) => String(row.id));
    await waitFor(async () => expect((await idsShown()).slice(0, 3)).toEqual(byStatus));
    // Leaving the page stops a window still on its way.
    windows.hold();
    press(header("ID"));
    const asked = () =>
      api.fetch.mock.calls.filter(([input]) => /\/window$/.test(String(input))).at(-1)?.[1]?.signal;
    await waitFor(() =>
      expect(windows.asked.some((ask) => ask.view.sort[0]?.column === "id")).toBe(false),
    );
    await waitFor(() =>
      expect(
        (api.windowCalls.at(-1)?.body?.view as { sort?: { column: string }[] })?.sort?.[0]?.column,
      ).toBe("id"),
    );
    const waiting = asked();
    expect(waiting?.aborted).toBe(false);
    tab.unmount();
    await waitFor(() => expect(waiting?.aborted).toBe(true));
  });
});

describe("a pivot the row limit cut", () => {
  useBoxes(1200, 800);
  /** Said of a retry that failed as the first did, which data that changed twice does too. */
  const OTHERS_UNREAD = /The other rows could not be read this time\./;
  function tickets(
    readsOn: ResultSet["readsOn"] = true,
    measure: ResultColumn["baseType"] = "integer",
    truncated = true,
  ) {
    const { api } = shop();
    const columns = [
      ...COLUMNS,
      { ...column("amount", "Amount", "aggregation", measure), additive: measure === "integer" },
    ];
    const rows = ALL.map((row) => ({ ...row, amount: measure === "integer" ? row.id : "value" }));
    const windows = new WindowsFixture({ columns, rows });
    api.windows = windows;
    api.questions.set(ID, {
      ...savedQuestion(ID, "Tickets", ordersQuery()),
      visualization: {
        type: "pivot",
        settings: { rows: "id", pivot: "status", measures: ["amount"], totals: true },
      },
    });
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, truncated ? LIMIT : 20).map((row) => [row.id, row.status ?? "", row.amount]),
      ),
      truncated,
      readsOn,
    });
    return { api, windows };
  }
  it.each(["no-order", "unsortable"])(
    "orders its own groups, even for %s, and keeps a cell sort on Refresh",
    async (code) => {
      const { api, windows } = tickets({ code, message: "Rows cannot be read in this order." });
      openQuestion(api, `/question/${ID}`);
      expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
      const answer = await answerRegion();
      expect(answer.textContent).not.toContain("Rows cannot be read");
      expect(answer.textContent).toContain("3,000 rows");
      expect(windows.asked.slice(0, 3).map((a) => a.window.part)).toEqual([
        "across",
        "totals",
        "pivot",
      ]);
      press(header("Paid"));
      await waitFor(async () => expect((await idsShown()).slice(0, 3)).toEqual(["1", "4", "7"]));
      const before = windows.asked.length;
      fireEvent.click(within(answer).getByRole("button", { name: "Refresh" }));
      await waitFor(() =>
        expect(
          windows.asked
            .slice(before)
            .some(
              (ask) =>
                ask.fresh &&
                ask.window.part === "pivot" &&
                ask.view.pivot?.sort[0]?.by.kind === "cell",
            ),
        ).toBe(true),
      );
      expect((await idsShown()).slice(0, 3)).toEqual(["1", "4", "7"]);
    },
  );
  it("asks for Refresh before falling back to the first rows when a heading still loses records", async () => {
    const { api, windows } = tickets();
    const answer = windows.answer.bind(windows);
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      const value = answer(ask, target);
      if (ask.window.part === "pivot") {
        const at = value.result.columns.findIndex((c) => c.name === pivotColumns.count(0));
        value.result.data[at] = Array(value.result.rowCount).fill(0);
      }
      return value;
    });
    openQuestion(api, `/question/${ID}`);
    const notice = await noticeShown();
    expect(notice.button?.textContent).toBe("Refresh");
    if (notice.button) fireEvent.click(notice.button);
    await screen.findByText(OTHERS_UNREAD, { selector: ".viz__notice" });
    expect((await answerRegion()).querySelector(".viz-reading")).toBeNull();
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(windows.asked.filter((a) => a.window.part === "across")).toHaveLength(2);
  });

  it("offers Refresh for every heading lost since a reading drew, and draws the first rows once the retry loses one too", async () => {
    const { api, windows } = tickets();
    /** Every third order takes another status, so a heading of the reading is gone. */
    const relabel = (status: string) => {
      windows.rows = windows.rows.map((row) =>
        Number(row.id) % 3 === 1 ? { ...row, status } : row,
      );
    };
    let changing = false;
    const read = windows.answer.bind(windows);
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      const value = read(ask, target);
      // Changed again before the totals are read, as a table written to all the time is.
      if (changing && ask.window.part === "across") relabel("Always another");
      return value;
    });
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const answer = await answerRegion();
    const go = (...keys: { key: string; ctrlKey?: boolean }[]) => {
      const grid = within(answer).getByRole("grid");
      grid.focus();
      for (const key of keys) fireEvent.keyDown(grid, key);
    };
    const toTheTop = () => go({ key: "Home", ctrlKey: true }, { key: "ArrowDown" });
    const toTheEnd = () => go({ key: "End", ctrlKey: true });
    const lost = async () => {
      const notice = await noticeShown();
      expect(notice.words).toBe("These rows are out of date.");
      expect(notice.button?.textContent).toBe("Refresh");
      expect(answer.querySelector(".viz-reading")).not.toBeNull();
      expect(answer.textContent).not.toMatch(OTHERS_UNREAD);
      return notice.button as HTMLElement;
    };
    relabel("Held");
    toTheEnd();
    for (const status of ["Lost", "Found"]) {
      const refresh = await lost();
      const before = windows.asked.length;
      fireEvent.click(refresh);
      // The last block has none after it to read, so the reading has drawn once its rows show.
      await waitFor(() => {
        expect(windows.asked.slice(before).some((a) => a.window.part === "pivot")).toBe(true);
        expect(answer.querySelector<HTMLElement>(".hg-status")?.hidden).toBe(true);
        expect(within(answer).getByRole("gridcell", { name: "3000" })).toBeDefined();
      });
      await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
      relabel(status);
      toTheTop();
      await lost();
      toTheEnd();
    }
    changing = true;
    const asked = windows.asked.length;
    fireEvent.click(await lost());
    await screen.findByText(OTHERS_UNREAD, { selector: ".viz__notice" });
    expect(answer.querySelector(".viz-reading")).toBeNull();
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    // One retry, which ended at its totals.
    expect(windows.asked.slice(asked).map((a) => a.window.part)).toEqual(["across", "totals"]);
  });

  /** Six yes or no under three headings, where a statement has room for so many cells. */
  function flags(cells: number) {
    const { api } = shop();
    const names = Array.from({ length: 6 }, (_, i) => `flag${i}`);
    const columns = [
      ...COLUMNS,
      ...names.map((name, i) => column(name, `Over ${i}`, "aggregation", "boolean")),
    ];
    const rows = ALL.map((row) => ({
      ...row,
      ...Object.fromEntries(names.map((name, i) => [name, row.id % 8 > i])),
    }));
    const windows = new WindowsFixture({ columns, rows, cells });
    api.windows = windows;
    api.questions.set(ID, {
      ...savedQuestion(ID, "Tickets", ordersQuery()),
      visualization: {
        type: "pivot",
        settings: { rows: "id", pivot: "status", measures: names, totals: false },
      },
    });
    api.answer = () => ({
      ...resultOf(
        columns,
        rows
          .slice(0, LIMIT)
          .map((row) => [row.id, row.status ?? "", ...names.map((_, i) => row.id % 8 > i)]),
      ),
      truncated: true,
      readsOn: true,
    });
    return { api, windows };
  }
  const TOO_LARGE =
    "Showing the first 2,000 rows. This pivot is too large for the database. Choose fewer values or filter the column across to show fewer headings.";
  /** The cells of the first row in view. */
  const firstCells = (answer: HTMLElement) =>
    [
      ...(answer
        .querySelector("[role=gridcell]")
        ?.closest("[role=row]")
        ?.querySelectorAll("[role=gridcell]") ?? []),
    ].map((cell) => cell.textContent);
  const partsAsked = (api: FakeQuestionApi) =>
    api.windowCalls.map(({ body }) => windowAsk(body).window.part);

  it("draws the first rows, with their limit and why, where six yes or no are too large to read on", async () => {
    const { api } = flags(17);
    openQuestion(api, `/question/${ID}`);
    const notice = await screen.findByText(/too large for the database/, {
      selector: ".viz__notice",
    });
    expect(notice.textContent).toBe(TOO_LARGE);
    const answer = await answerRegion();
    expect(answer.querySelector(".viz-reading")).toBeNull();
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    // The first order is over 0 and not over 1.
    expect(firstCells(answer).slice(0, 3)).toEqual(["1", "Yes", "No"]);
    expect(answer.querySelector("[role=row][data-state]")).toBeNull();
    // Refused once, and not asked for again.
    expect(partsAsked(api)).toEqual(["across", "totals", "pivot"]);
  });

  it("reads six yes or no on where they fit", async () => {
    const { api } = flags(18);
    openQuestion(api, `/question/${ID}`);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    const answer = await answerRegion();
    expect(answer.querySelector(".viz-reading")).not.toBeNull();
    expect(firstCells(answer).slice(0, 3)).toEqual(["1", "Yes", "No"]);
    expect(answer.textContent).toContain("3,000 rows");
    expect(answer.textContent).not.toMatch(/too large/);
  });

  it("draws the first rows where a sort makes the pivot too large, and reads it on without once read again", async () => {
    const { api, windows } = tickets();
    const first = api.answer;
    // From the cache, so the page offers Refresh beside rows that do not read on.
    api.answer = (run) => ({ ...first(run), fromCache: true }) as ResultSet;
    const read = windows.answer.bind(windows);
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      windows.cells = ask.view.pivot?.sort.length ? 2 : undefined;
      return read(ask, target);
    });
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    press(header("Paid"));
    expect(
      (await screen.findByText(/too large for the database/, { selector: ".viz__notice" }))
        .textContent,
    ).toBe(TOO_LARGE);
    const answer = await answerRegion();
    expect(answer.querySelector(".viz-reading")).toBeNull();
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    const before = windows.asked.length;
    fireEvent.click(within(answer).getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(answer.querySelector(".viz-reading")).not.toBeNull());
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    expect(windows.asked.slice(before).every((ask) => !ask.view.pivot?.sort.length)).toBe(true);
    expect(answer.textContent).not.toMatch(/too large/);
  });

  /** A pivot whose first page of rows is refused so each time it is asked for. */
  function refusing(refused: NoviError) {
    const { api, windows } = flags(18);
    const read = windows.answer.bind(windows);
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      if (ask.window.part === "pivot") throw refused;
      return read(ask, target);
    });
    openQuestion(api, `/question/${ID}`);
    return api;
  }

  it("draws no rows it holds where its reading ended before a first page", async () => {
    refusing(
      new NoviError("conflict", "The data source changed.", { details: { reading: "expired" } }),
    );
    expect((await noticeShown()).words).toBe("These rows are out of date.");
    const answer = await answerRegion();
    expect(answer.querySelector(".viz-reading")).not.toBeNull();
    expect(answer.querySelector("[role=row]:not([data-state]) [role=gridcell]")).toBeNull();
    expect(answer.textContent).not.toMatch(/Showing the first/);
  });

  it("says that a first page is not the person's to see, with no rows, and asks for it once", async () => {
    const api = refusing(
      new NoviError("forbidden", "You do not have access to the data this reads."),
    );
    // Its tables, read again after the refusal, are theirs still: the page is drawn again.
    expect(
      await screen.findByText(/^You do not have access to the data this reads\./),
    ).toBeDefined();
    await waitFor(() => expect(document.querySelector(".viz-reading")).toBeNull());
    await screen.findByRole("button", { name: /^Data: / });
    const asked = partsAsked(api);
    expect(asked.filter((part) => part === "pivot")).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(partsAsked(api)).toEqual(asked);
    expect(document.querySelector("[role=gridcell]")).toBeNull();
  });

  it("keeps the first pivot rows and gives the stopping reason once", async () => {
    const { api, windows } = tickets();
    const answer = windows.answer.bind(windows);
    const reason = "These keys are too long. Filter the table.";
    vi.spyOn(windows, "answer").mockImplementation((ask, target) => {
      const value = answer(ask, target);
      return ask.window.part === "pivot" && value.more
        ? { ...value, next: null, stop: reason }
        : value;
    });
    openQuestion(api, `/question/${ID}`);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    const region = await answerRegion();
    expect(region.textContent?.split(reason)).toHaveLength(2);
    expect(region.textContent).not.toContain("Unread");
  });

  it("reads on with text in its cells", async () => {
    const { api, windows } = tickets(true, "string");
    openQuestion(api, `/question/${ID}`);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    const answer = await answerRegion();
    expect(answer.querySelector(".viz-reading")).not.toBeNull();
    expect(within(answer).getAllByText("value").length).toBeGreaterThan(2);
    expect(windows.asked.slice(0, 3).map((a) => a.window.part)).toEqual([
      "across",
      "totals",
      "pivot",
    ]);
  });
  it("keeps a complete pivot in the page", async () => {
    const { api } = tickets(true, "integer", false);
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    expect(api.windowCalls).toHaveLength(0);
  });
  it.each([
    { headings: 170, drawn: "a pivot" },
    { headings: 171, drawn: "a table that says why" },
  ])("draws six values under $headings headings as $drawn", async ({ headings }) => {
    const { api } = shop();
    const names = Array.from({ length: 6 }, (_, i) => `amount${i + 1}`);
    const columns = [
      ...COLUMNS,
      ...names.map((name, i) => ({
        ...column(name, `Amount ${i + 1}`, "aggregation", "integer"),
        additive: true,
      })),
    ];
    api.questions.set(ID, {
      ...savedQuestion(ID, "Tickets", ordersQuery()),
      visualization: {
        type: "pivot",
        settings: { rows: "id", pivot: "status", measures: names, totals: false },
      },
    });
    api.answer = () =>
      resultOf(
        columns,
        Array.from({ length: headings }, (_, i) => [
          i + 1,
          `Status ${i + 1}`,
          ...names.map(() => 1),
        ]),
      );
    openQuestion(api, `/question/${ID}`);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
    const answer = await answerRegion();
    expect(answer.textContent).not.toMatch(/could not draw/i);
    expect(answer.querySelector("[data-kind=pivot]") !== null).toBe(headings === 170);
    expect(answer.querySelector(".viz__notice")?.textContent ?? null).toBe(
      headings === 170
        ? null
        : "Too many columns for a pivot, so its rows are shown as a table. Choose fewer values or filter “Status”.",
    );
  });
  it.each(["limited", "several-sources", "language"])(
    "gives the table's reason for %s",
    async (code) => {
      const { api } = tickets({ code, message: "This question cannot read on." });
      openQuestion(api, `/question/${ID}`);
      await screen.findByText(/This question cannot read on/, { selector: ".viz__notice" });
      expect(api.windowCalls).toHaveLength(0);
    },
  );
  it("shows the window's wait, then its work, and clears an abandoned wait", async () => {
    const { api, windows } = tickets();
    api.heartbeats = [{ type: "heartbeat", state: "waiting" }];
    const first = windows.hold();
    openQuestion(api, `/question/${ID}`);
    await lineSays(/Waiting for other questions to finish/);
    const next = windows.hold();
    api.heartbeats = [{ type: "heartbeat", state: "running" }];
    first();
    await lineSays(/Running in the database/);
    next();
    await idsShown();
    const answer = await answerRegion();
    await waitFor(() =>
      expect(windows.asked.filter((a) => a.window.part === "pivot").length).toBeGreaterThan(1),
    );
    expect(answer.querySelector(".viz__footer")?.textContent).not.toMatch(/Waiting for|Running in/);
    const held = windows.hold();
    api.heartbeats = [{ type: "heartbeat", state: "waiting" }];
    press(header("Paid"));
    await lineSays(/Waiting for other questions to finish/);
    api.heartbeats = [];
    press(header("Shipped"));
    await waitFor(async () => expect((await idsShown()).slice(0, 3)).toEqual(["2", "5", "8"]));
    expect(answer.querySelector(".viz__footer")?.textContent).not.toMatch(/Waiting for/);
    held();
  });

  it("gives the engine restart message and retries the pivot against the same question", async () => {
    const { api, windows } = tickets();
    const restart =
      "This data source’s engine was restarted. Run the question again. If it keeps happening, narrow the question or ask an administrator to check the engine’s memory limit.";
    windows.fail(new NoviError("query-failed", restart));
    openQuestion(api, `/question/${ID}`);
    const notice = await noticeShown();
    expect(notice.words).toBe(`Some rows could not be read. ${restart}`);
    expect(notice.button?.textContent).toBe("Retry");
    if (notice.button) fireEvent.click(notice.button);
    expect((await idsShown()).slice(0, 3)).toEqual(["1", "2", "3"]);
  });

  it("offers Retry for a network failure, and Refresh for a reading that expired", async () => {
    const { api, windows } = tickets();
    windows.fail(new NoviError("unavailable", "The connection broke."));
    openQuestion(api, `/question/${ID}`);
    const failure = await noticeShown();
    expect(failure.button?.textContent).toBe("Retry");
    if (failure.button) fireEvent.click(failure.button);
    await idsShown();
    windows.expireAll();
    const grid = within(await answerRegion()).getByRole("grid");
    grid.focus();
    fireEvent.keyDown(grid, { key: "End", ctrlKey: true });
    const expired = await noticeShown();
    expect(expired.words).toContain("These rows are out of date.");
    expect(expired.button?.textContent).toBe("Refresh");
  });
  it.each(["stale revision", "lost access", "unreachable window"])(
    "handles %s between pivot pages as it does between table pages",
    async (change) => {
      const { api, windows } = tickets();
      openQuestion(api, `/question/${ID}`);
      await idsShown();
      await waitFor(() =>
        expect(windows.asked.filter((a) => a.window.part === "pivot").length).toBeGreaterThan(1),
      );
      const revision = api.questions.get(ID)?.revision ?? 0;
      const far =
        "The data source cannot reach these rows from the last ones read. Scroll to them from the rows above, sort the other way, or filter the table.";
      if (change === "stale revision") api.saveAsSomeoneElse(ID, { name: "Tickets, renamed" });
      else if (change === "lost access")
        api.tables = [{ ...orders, access: { level: "none", rowsLimited: false } }];
      else windows.fail(new NoviError("invalid-request", far, { details: { reading: "too-far" } }));
      const scroller = (await answerRegion()).querySelector<HTMLElement>(".hg-scroller");
      if (!scroller) throw new Error("No scroller.");
      scroller.scrollTop = 1500 * 40;
      fireEvent.scroll(scroller);
      const notice = await noticeShown();
      if (change === "unreachable window") {
        expect(notice.words).toBe(far);
        expect(notice.button).toBeNull();
        return;
      }
      expect(notice.words).toBe("These rows are out of date.");
      expect(notice.button?.textContent).toBe("Refresh");
      if (change === "lost access") {
        await lineSays(/^You do not have access to the data this reads\. Ask an administrator/);
      } else {
        if (notice.button) fireEvent.click(notice.button);
        await waitFor(() =>
          expect(
            api.windowCalls.some(
              ({ body }) => body?.revision === revision + 1 && body?.reading === null,
            ),
          ).toBe(true),
        );
        await idsShown();
      }
    },
  );
  it("closes an open drill and takes no new clicks when the pivot goes out of date", async () => {
    const { api, windows } = tickets();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    const grid = within(await answerRegion()).getByRole("grid");
    const explore = () => {
      grid.focus();
      fireEvent.keyDown(grid, { key: "Home", ctrlKey: true });
      fireEvent.keyDown(grid, { key: "ArrowDown" });
      fireEvent.keyDown(grid, { key: "Enter" });
    };
    const menu = { name: "Explore this value" };
    explore();
    expect(await screen.findByRole("menu", menu)).toBeDefined();
    windows.expireAll();
    const scroller = (await answerRegion()).querySelector<HTMLElement>(".hg-scroller");
    if (!scroller) throw new Error("No scroller.");
    scroller.scrollTop = 1500 * 40;
    fireEvent.scroll(scroller);
    expect((await noticeShown()).words).toBe("These rows are out of date.");
    await waitFor(() => expect(screen.queryByRole("menu", menu)).toBeNull());
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await idsShown();
    explore();
    expect(screen.queryByRole("menu", menu)).toBeNull();
  });

  it("disowns a late sort while a second sort answers", async () => {
    const { api, windows } = tickets();
    openQuestion(api, `/question/${ID}`);
    await idsShown();
    await waitFor(() =>
      expect(windows.asked.filter((a) => a.window.part === "pivot").length).toBeGreaterThan(1),
    );
    const first = windows.hold();
    const count = api.windowCalls.length;
    press(header("Paid"));
    await waitFor(() => expect(api.windowCalls.length).toBeGreaterThan(count));
    const signal = api.fetch.mock.calls
      .filter(([url]) => String(url).endsWith("/window"))
      .at(-1)?.[1]?.signal;
    press(header("Shipped"));
    await waitFor(() => expect(signal?.aborted).toBe(true));
    first();
    await waitFor(async () => expect((await idsShown()).slice(0, 3)).toEqual(["2", "5", "8"]));
  });
});
