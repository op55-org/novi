import { NoviError, pivotColumns, type ResultColumn, type ResultSet } from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { windowAsk } from "../windows.ts";
import {
  ALL,
  answerRegion,
  COLUMNS,
  header,
  ID,
  idsShown,
  LIMIT,
  lineSays,
  noticeShown,
  press,
  shop,
} from "./cut-answers.tsx";
import { orders, ordersQuery } from "./fixtures.tsx";
import { type FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A pivot the row limit cut reads on as a table does (`large-tables.test.tsx`),
 * its headings and its totals with its rows.
 */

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
    // Past the totals row, which reads none of the rows it stands under, to the last of them.
    const toTheEnd = () => go({ key: "End", ctrlKey: true }, { key: "ArrowUp" });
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
    // One retry, which ended at its first page.
    expect(windows.asked.slice(asked).map((a) => a.window.part)).toEqual([
      "across",
      "totals",
      "pivot",
    ]);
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
  it("gives the table's reason for limited", async () => {
    const { api } = tickets({ code: "limited", message: "This question cannot read on." });
    openQuestion(api, `/question/${ID}`);
    await screen.findByText(/This question cannot read on/, { selector: ".viz__notice" });
    expect(api.windowCalls).toHaveLength(0);
  });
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
    expect(notice.words).toBe(`Some cells could not be read. ${restart}`);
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
    fireEvent.keyDown(grid, { key: "ArrowUp" });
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
      if (change === "lost access") {
        expect(
          await screen.findByText(
            /^You do not have access to the data this reads\. Ask an administrator/,
          ),
        ).toBeDefined();
        expect(document.querySelector("[role=gridcell]")).toBeNull();
        return;
      }
      const notice = await noticeShown();
      if (change === "unreachable window") {
        expect(notice.words).toBe(far);
        expect(notice.button).toBeNull();
        return;
      }
      expect(notice.words).toBe("These rows are out of date.");
      expect(notice.button?.textContent).toBe("Refresh");
      if (notice.button) fireEvent.click(notice.button);
      await waitFor(() =>
        expect(
          api.windowCalls.some(
            ({ body }) => body?.revision === revision + 1 && body?.reading === null,
          ),
        ).toBe(true),
      );
      await idsShown();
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
