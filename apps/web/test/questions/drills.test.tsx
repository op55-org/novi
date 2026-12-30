import { call, col, lit, type ResultColumn } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { draftAddress } from "../../src/features/questions/draft.ts";
import { resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";
import { answerChart } from "./shop.tsx";

/**
 * What a click on an answer offers on the question page: the rows a bin of
 * a question of rows stands for, and nothing at all, not even a menu,
 * where a target offers nothing.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000b201";

const raw = (name: string, displayName: string, baseType: ResultColumn["baseType"]) =>
  ({
    name,
    displayName,
    baseType,
    kind: "raw",
    role: name === "id" ? "dimension" : "measure",
    encoding: "f64",
    field: { schema: null, table: "orders", column: name },
  }) satisfies ResultColumn;

/** Orders' totals, drawn as a histogram of their totals: twelve rows, from 10 to 120. */
function totals() {
  const api = new FakeQuestionApi();
  api.questions.set(ID, {
    ...savedQuestion(ID, "Order totals", ordersQuery()),
    visualization: { type: "histogram", settings: { x: "total" } },
  });
  api.answer = () =>
    resultOf(
      [raw("id", "ID", "integer"), raw("total", "Total", "decimal")],
      Array.from({ length: 12 }, (_, index) => [index + 1, (index + 1) * 10]),
    );
  return api;
}

/** The same orders, drawn as a table. */
function table() {
  const api = totals();
  api.questions.set(ID, {
    ...savedQuestion(ID, "Order totals", ordersQuery()),
    visualization: { type: "table", settings: {} },
  });
  return api;
}

/** A cell of the table's body, once it is drawn. */
async function cell(text: string) {
  const answer = await screen.findByRole("region", { name: "Answer" });
  return waitFor(() => {
    const found = [...answer.querySelectorAll<HTMLElement>("[role=gridcell]")].find(
      (each) => each.textContent === text,
    );
    if (!found) throw new Error(`No cell reads ${text}.`);
    return found;
  });
}

/** Orders by status, drawn as one bar of 7 paid ones. */
function paid() {
  const api = totals();
  api.questions.set(ID, {
    ...savedQuestion(ID, "Orders by status", {
      ...ordersQuery(),
      stages: [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    }),
    visualization: { type: "bar", settings: {} },
  });
  api.answer = () =>
    resultOf(
      [
        {
          ...raw("status", "Status", "string"),
          kind: "breakout",
          role: "dimension",
          encoding: "string",
        },
        { ...raw("count", "Count", "integer"), kind: "aggregation", role: "measure" },
      ],
      [["Paid", 7]],
    );
  return api;
}

describe("a click on an answer of rows", () => {
  useBoxes(1200, 800);

  it("on a bin offers the rows in it, and shows them", async () => {
    const api = totals();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    await user.click(within(menu).getByRole("menuitem", { name: "See these Orders" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    const filters = api.runs.at(-1)?.query?.stages[0]?.filters ?? [];
    expect(filters).toHaveLength(1);
    const [bin] = filters;
    // The first bin: from its start, up to the next bin's start, not including it.
    expect(bin).toEqual(
      call("and", [
        call(">=", [col("total"), lit(expect.any(Number))]),
        call("<", [col("total"), lit(expect.any(Number))]),
      ]),
    );
  });

  it("offers the rows behind a bar first, then a split, then the comparisons with its value as one", async () => {
    const api = paid();
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    (await answerChart()).focus();
    await user.keyboard("{ArrowRight}{Enter}");
    const menu = await screen.findByRole("menu", { name: "Explore this value" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["See these Orders", "Split by…", "Filter by this value"]);
    // The keyboard goes through them as through the columns to split by.
    await user.keyboard("{End}{ArrowRight}");
    const less = await screen.findByRole("menuitem", { name: "Count is less than 7" });
    expect(screen.getByRole("menuitem", { name: "Status is Paid" })).toBeDefined();
    await user.click(less);
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(api.runs.at(-1)?.query?.stages.at(-1)?.filters).toEqual([
      call("<", [col("count"), lit(7)]),
    ]);
  });

  it.each([
    ["a saved question's page", (api: FakeQuestionApi) => openQuestion(api, `/question/${ID}`)],
    [
      "one that is not saved, whose address stays",
      (api: FakeQuestionApi) => {
        const { query } = api.questions.get(ID) ?? {};
        if (query?.type !== "structured") throw new Error("No question to drill into.");
        const draft = { query, visualization: { type: "bar", settings: {} } };
        return openQuestion(
          api,
          (keep) => `/question/new?q=${encodeURIComponent(draftAddress(keep, draft))}`,
        );
      },
    ],
  ])("a drill on %s leaves the keyboard to the page that comes", async (_, open) => {
    const api = paid();
    open(api);
    const user = userEvent.setup();
    const chart = await answerChart();
    chart.focus();
    await user.keyboard("{ArrowRight}{Enter}");
    await screen.findByRole("menu", { name: "Explore this value" });
    const given = vi.fn();
    chart.addEventListener("focus", given);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement?.id).toBe("main"));
    expect(given).not.toHaveBeenCalled();
  });

  it("opens a drill's choices in the menu's place on a phone, with the way back first", async () => {
    const { happyDOM } = window as Window & {
      happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
    };
    happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const api = paid();
      openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      (await answerChart()).focus();
      await user.keyboard("{ArrowRight}{Enter}");
      const menu = within(await screen.findByRole("menu", { name: "Explore this value" }));
      const listed = () => menu.getAllByRole("menuitem").map((item) => item.textContent);
      const before = listed();
      await user.click(menu.getByRole("menuitem", { name: "Split by…" }));
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(listed()[0]).toBe("Split by…");
      expect(document.activeElement?.textContent).toBe(listed()[1]);
      await user.click(menu.getByRole("menuitem", { name: "Split by…" }));
      expect(listed()).toEqual(before);
      expect(document.activeElement?.textContent).toBe("Split by…");
      await user.keyboard("{Enter}");
      const [, first] = listed();
      await user.click(menu.getByRole("menuitem", { name: first ?? "" }));
      await waitFor(() => expect(api.runs).toHaveLength(2));
    } finally {
      happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

  it("opened from the keyboard, gives the focus back to the chart on Escape", async () => {
    openQuestion(totals(), `/question/${ID}`);
    const user = userEvent.setup();
    const figure = await answerChart();
    figure.focus();
    await user.keyboard("{ArrowRight}{Enter}");
    await screen.findByRole("menu", { name: "Explore this value" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull(),
    );
    expect(document.activeElement).toBe(figure);
  });

  it("on a table's cell clicked, gives the focus back to the table on Escape, and keeps it where a click elsewhere puts it", async () => {
    openQuestion(table(), `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await cell("30"));
    const grid = (await cell("30")).closest<HTMLElement>("[role=grid],[role=treegrid]");
    await screen.findByRole("menu", { name: "Explore this value" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull(),
    );
    // Where the table's keys (Ctrl+C among them) act on what the click selected.
    expect(grid?.contains(document.activeElement)).toBe(true);

    await user.click(await cell("40"));
    await screen.findByRole("menu", { name: "Explore this value" });
    const heading = screen.getByRole("heading", { name: "Order totals" });
    heading.tabIndex = -1;
    await user.click(heading);
    await waitFor(() =>
      expect(screen.queryByRole("menu", { name: "Explore this value" })).toBeNull(),
    );
    expect(grid?.contains(document.activeElement)).toBe(false);
  });
});
