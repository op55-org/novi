import { EditorSelection } from "@codemirror/state";
import {
  datasourceRoutes,
  type NativeQuery,
  type Question,
  querySchema,
  type ResultColumn,
} from "@novi/core";
import { WindowsFixture } from "@novi/viz/fixtures";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { startsOf, withStarts } from "../../src/features/questions/sql/starts.tsx";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { ENGINES } from "../admin/engines.ts";
import { column, Gate, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { DATASOURCE, datasource, ordersQuery, patternLanguage } from "./fixtures.tsx";
import { FakeQuestionApi, OTHER_COLLECTION_ID, openQuestion, savedQuestion } from "./harness.tsx";
import { change, holdSelectionChange, sqlEditor, type } from "./sql-editor.ts";

/**
 * Writing SQL on the question page, as a person does it: the editor, Run,
 * the tags found in the text and their settings and controls, the answer,
 * saving, and the refusals the server sends, over a fake as strict as the
 * server (SQL without the grant, a required tag without a value, two
 * statements, a tag the query does not declare, a stale revision).
 */

beforeEach(holdSelectionChange);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ID = "0193b000-0000-7000-8000-00000000d001";
const NEW_SQL = "/question/new?mode=sql";
/** More digits than a JavaScript number holds. */
const LONG = "12345678901234567890";

const variables = () => screen.getByRole("list", { name: "Variables" });
/** The tags listed beside the editor, by what each is called. */
const tagLabels = () =>
  within(variables())
    .getAllByRole("listitem")
    .map((item) => item.querySelector(".sql-tags__label")?.textContent);
const tagHead = (label: string) =>
  within(variables()).getByRole("button", { name: new RegExp(`^${label}`) });
const chip = (name: string) =>
  within(screen.getByRole("group", { name: "Filters" })).getByRole("button", {
    name: new RegExp(`^${name}`),
  });
/** The answer, once there is one (before the first run, a line says how to get one). */
const answer = () => screen.findByRole("region", { name: "Answer" });
const lastRun = (api: FakeQuestionApi) => api.runs.at(-1);

/** A saved SQL question of the sample shop, by status, with "paid" as its default. */
function byStatus(): NativeQuery {
  return {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: DATASOURCE,
    text: "SELECT id, total FROM orders WHERE status = {{status}}",
    tags: [{ name: "status", kind: "value", type: "text", default: "paid" }],
  };
}

/** A column as the server describes one of SQL's: by its name and type, and nothing of what made it. */
const written = (name: string, baseType: ResultColumn["baseType"]): ResultColumn => ({
  ...column(name, name, baseType === "string" ? "breakout" : "aggregation", baseType),
  kind: "raw",
  reportedName: name,
});

function shop() {
  const api = new FakeQuestionApi();
  api.answer = () =>
    resultOf(
      [written("id", "integer"), written("total", "decimal")],
      [
        [1, 120],
        [2, 80],
      ],
    );
  return api;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

describe("a SQL question on a phone", () => {
  type Happy = typeof window & {
    happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
  };
  useBoxes(390, 844);

  it("goes on to the next value the SQL needs in the sheet its controls are in", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const api = shop();
      api.questions.set(
        ID,
        savedQuestion(ID, "Large orders", {
          ...byStatus(),
          text: "SELECT id, total FROM orders WHERE status = {{status}} AND total > {{least}}",
          tags: [
            { name: "status", kind: "value", type: "text", required: true },
            { name: "least", kind: "value", type: "number", required: true },
          ],
        }),
      );
      openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      expect(
        await within(await answer()).findByText("Status and Least need a value"),
      ).toBeDefined();
      expect(screen.getByRole("button", { name: /^Filters/ }).dataset.missing).toBe("");
      await user.click(screen.getByRole("button", { name: "Choose a value" }));
      const status = within(await screen.findByRole("dialog", { name: "Status" }));
      await user.type(status.getByRole("combobox"), "paid{Enter}");
      const least = within(await screen.findByRole("dialog", { name: "Least" }));
      // Nothing is asked of the server until it can be answered.
      expect(api.runs).toHaveLength(0);
      await user.type(least.getByRole("combobox"), "5{Enter}");
      await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ status: "paid", least: "5" }));
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

  it("lists the tables and their fields in the dialog Tables opens", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      openQuestion(shop(), NEW_SQL);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Tables" }));
      const tables = within(await screen.findByRole("dialog", { name: "Tables" }));
      await user.click(await tables.findByRole("button", { name: "Fields of orders" }));
      expect(await tables.findByRole("button", { name: /^status/ })).toBeDefined();
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

describe("a new SQL query", () => {
  useBoxes(1200, 800);

  it("runs what was written when Run is pressed, and not before", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    expect(await screen.findByRole("heading", { name: "New SQL query" })).toBeDefined();
    const view = await sqlEditor();
    type(view, "SELECT id, total FROM orders");
    expect(await screen.findByText("Run the query to see its answer.")).toBeDefined();
    expect(api.runs).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.sql).toMatchObject({ text: "SELECT id, total FROM orders", tags: [] });
    expect(lastRun(api)?.draftOf).toBeUndefined();
    // Whoever changed a row a moment ago sees it: the data source is asked, not the cache.
    expect(lastRun(api)?.fresh).toBe(true);
    expect(await within(await answer()).findByText("120")).toBeDefined();
    // Things with a key are rows, whose table this is.
    expect(within(await answer()).getByRole("grid")).toBeDefined();
    expect(within(await answer()).queryByRole("button", { name: "Show as table" })).toBeNull();
  });

  it("draws a summary written in SQL as a chart where one shows the whole of it", async () => {
    const api = shop();
    api.answer = () =>
      resultOf(
        [written("status", "string"), written("orders", "integer")],
        [
          ["Paid", 40],
          ["Shipped", 25],
        ],
      );
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    type(await sqlEditor(), "SELECT status, count(*) AS orders FROM orders GROUP BY status");
    await user.click(await screen.findByRole("button", { name: "Run" }));
    const region = within(await answer());
    expect(await region.findByRole("figure")).toBeDefined();
    expect(region.getByRole("button", { name: "Visualization: Automatic, Bar" })).toBeDefined();
    await user.click(region.getByRole("button", { name: "Show as table" }));
    expect(await region.findByRole("grid")).toBeDefined();
  });

  it("withdraws a manual answer when SQL access ends and reads only the same draft when it returns", async () => {
    const api = shop();
    const { queryClient } = openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "select total from orders");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await within(await answer()).findByText("120");
    const refresh = () =>
      act(() => queryClient.refetchQueries({ queryKey: apiKey(datasourceRoutes.list) }));
    api.datasource = {
      ...datasource,
      access: { sourceLevel: "view", canQuery: false, canWriteNative: false },
    };
    await refresh();
    await screen.findByText("You do not have access to run this SQL draft.");
    expect(screen.queryByText("120")).toBeNull();
    expect(api.runs).toHaveLength(1);
    api.datasource = datasource;
    await refresh();
    await within(await answer()).findByText("120");
    expect(api.runs).toHaveLength(2);
    expect(lastRun(api)?.sql?.text).toBe("select total from orders");
  });

  it("reads on a table the row limit cut, with the columns its run described", async () => {
    const api = shop();
    const columns = [written("id", "integer"), written("total", "decimal")];
    const rows = Array.from({ length: 3_000 }, (_, index) => ({ id: index + 1, total: index }));
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, 2_000).map((row) => [row.id, row.total]),
      ),
      truncated: true,
      readsOn: true,
    });
    api.windows = new WindowsFixture({ columns, rows });
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    type(await sqlEditor(), "SELECT id, total FROM orders");
    await user.click(await screen.findByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.windowCalls.length).toBeGreaterThan(0));
    const sent = api.windowCalls[0];
    expect(sent?.path).toBe("/api/v1/queries/window");
    expect(sent?.body?.query).toMatchObject({ text: "SELECT id, total FROM orders" });
    // Its columns as the run's answer carried them, sealed by the server, never as the page has them.
    expect(sent?.body?.columns).toEqual(expect.stringMatching(/^sealed:/));
    expect(sent?.body?.columns).toContain("SELECT id, total FROM orders");
    expect(await within(await answer()).findByText(/Opened/)).toBeDefined();
    // Sorted by its heading, the table reads in that order, and its file is in it, read by the
    // columns its run sealed.
    const heading = [...(await answer()).querySelectorAll<HTMLElement>("[role=columnheader]")].find(
      (each) => each.querySelector(".hg-title")?.textContent === "total",
    );
    if (heading === undefined) throw new Error("No heading total.");
    await user.click(heading);
    const down = [{ column: "total", direction: "asc" }];
    await waitFor(() =>
      expect(
        api.windowCalls.some((call) => sameJson(call.body?.view, { version: 1, sort: down })),
      ).toBe(true),
    );
    await user.click(within(await answer()).getByRole("button", { name: "Download" }));
    await user.click(await screen.findByRole("menuitem", { name: "CSV" }));
    await waitFor(() => expect(api.downloads).toHaveLength(1));
    expect(api.downloads[0]).toEqual({
      path: "/api/v1/queries/download",
      body: {
        format: "csv",
        query: expect.objectContaining({ text: "SELECT id, total FROM orders" }),
        parameters: {},
        sort: down,
        columns: sent?.body?.columns,
      },
    });
    expect(screen.queryByText("Novi could not download this question")).toBeNull();
  });

  it("says why in the server's words, with no rows, once the person may no longer write the SQL its table reads", async () => {
    const api = shop();
    const columns = [written("id", "integer"), written("total", "decimal")];
    const rows = Array.from({ length: 3_000 }, (_, index) => ({ id: index + 1, total: index }));
    api.answer = () => ({
      ...resultOf(
        columns,
        rows.slice(0, 2_000).map((row) => [row.id, row.total]),
      ),
      truncated: true,
      readsOn: true,
    });
    api.windows = new WindowsFixture({ columns, rows });
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    type(await sqlEditor(), "SELECT id, total FROM orders");
    await user.click(await screen.findByRole("button", { name: "Run" }));
    const region = await answer();
    const heading = await waitFor(() => {
      const found = [...region.querySelectorAll<HTMLElement>("[role=columnheader]")].find(
        (each) => each.querySelector(".hg-title")?.textContent === "total",
      );
      if (found === undefined) throw new Error("No heading total.");
      return found;
    });
    await user.click(heading);
    expect(await within(region).findByText(/Opened/)).toBeDefined();
    // The right to write SQL taken away: the next window is refused as running it is.
    api.datasource = {
      ...datasource,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: false },
    };
    const scroller = region.querySelector<HTMLElement>(".viz-reading .hg-scroller");
    if (scroller === null) throw new Error("No table that reads on.");
    scroller.scrollTop = 2_500 * 40;
    scroller.dispatchEvent(new Event("scroll"));
    expect(
      await screen.findByText(
        /^You may build questions on this data source, but not write SQL on it/,
      ),
    ).toBeDefined();
    expect(document.querySelector("[role=gridcell]")).toBeNull();
    expect(api.runs).toHaveLength(1);
  });

  it("runs with Ctrl or Cmd and Enter from the editor", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const view = await sqlEditor();
    type(view, "SELECT 1");
    view.focus();
    const user = userEvent.setup();
    await user.keyboard("{Control>}{Enter}{/Control}");
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.sql?.text).toBe("SELECT 1");
  });

  it("types over a selection itself, where the browser would write a style attribute", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const view = await sqlEditor();
    type(view, "SELECT status, count FROM orders");
    /** Types `text` over what is selected, as the browser sends it before changing anything. */
    const typeOver = (from: number, to: number, text: string) => {
      view.dispatch({ selection: EditorSelection.range(from, to) });
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data: text,
        bubbles: true,
        cancelable: true,
      });
      view.contentDOM.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const text = () => view.state.doc.toString();

    // The editor puts the text in, so the browser changes nothing itself.
    expect(typeOver(0, "SELECT status".length, "SELECT channel")).toBe(true);
    expect(text()).toBe("SELECT channel, count FROM orders");
    // A bracket typed over a selection still goes around it.
    const count = text().indexOf("count");
    expect(typeOver(count, count + "count".length, "(")).toBe(true);
    expect(text()).toBe("SELECT channel, (count) FROM orders");
    // At a cursor, typing stays the browser's.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    const atCursor = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: "x",
      bubbles: true,
      cancelable: true,
    });
    view.contentDOM.dispatchEvent(atCursor);
    expect(atCursor.defaultPrevented).toBe(false);

    /** Typing as the browser sends it when it is about to replace `from` to `to` of the editor's nodes. */
    const typeAt = (from: number, to: number, data: string) => {
      const content = view.contentDOM;
      const event = new InputEvent("beforeinput", {
        inputType: "insertText",
        data,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(event, "getTargetRanges", {
        value: () => [
          {
            startContainer: content,
            startOffset: from,
            endContainer: content,
            endOffset: to,
            collapsed: from === to,
          },
        ],
      });
      content.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const lines = view.contentDOM.childNodes.length;
    // A selection made and typed over in one go, before the editor hears of it: what the
    // browser is about to replace is typed over, not the cursor the editor last knew.
    expect(view.state.selection.main.empty).toBe(true);
    expect(typeAt(0, lines, "SELECT 1")).toBe(true);
    expect(text()).toBe("SELECT 1");
    // The other way about: the editor still holds a selection where the browser has a cursor.
    // Typing stays the browser's, and takes nothing of what the editor held.
    view.dispatch({ selection: EditorSelection.range(0, "SELECT".length) });
    expect(typeAt(lines, lines, "x")).toBe(false);
    expect(text()).toBe("SELECT 1");
    expect(view.state.selection.main).toMatchObject({ from: 8, to: 8 });

    // Where the browser names no range (Chrome names none for text put in without keys), what
    // the document has selected is what typing replaces, heard of by the editor or not.
    view.dispatch({ selection: EditorSelection.cursor(0) });
    document.getSelection()?.setBaseAndExtent(view.contentDOM, 0, view.contentDOM, lines);
    expect(view.state.selection.main.empty).toBe(true);
    const unnamed = new InputEvent("beforeinput", {
      inputType: "insertText",
      data: "SELECT 2",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(unnamed, "getTargetRanges", { value: () => [] });
    view.contentDOM.dispatchEvent(unnamed);
    expect(unnamed.defaultPrevented).toBe(true);
    expect(text()).toBe("SELECT 2");
  });

  it("finds tags as the server does: not in strings or comments, optional in brackets", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(
      view,
      [
        "SELECT id, total FROM orders -- {{in_a_comment}}",
        "WHERE status = {{status}} AND note <> '{{in_a_string}}'",
        "[[AND total > {{least}}]]",
      ].join("\n"),
    );
    await waitFor(() => expect(tagLabels()).toEqual(["Status", "Least"]));

    // Status cannot run without a value: nothing is sent, and its control opens with the caret in it.
    await user.click(screen.getByRole("button", { name: "Run" }));
    const control = await screen.findByRole("dialog", { name: "Status" });
    await waitFor(() => expect(document.activeElement).toBe(within(control).getByRole("combobox")));
    expect(api.runs).toHaveLength(0);
    await user.keyboard("paid{Enter}");

    // Enter applies it, and it runs at once; the optional clause's tag, without one, is not sent.
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(lastRun(api)?.parameters).toEqual({ status: "paid" });
    expect(await within(await answer()).findByText("120")).toBeDefined();
  });

  it.each([
    {
      over: "a dialog",
      open: () => screen.getByRole("button", { name: "Save" }).click(),
      field: () => screen.findByRole<HTMLInputElement>("textbox", { name: "Name" }),
    },
    {
      over: "the search",
      open: () => void fireEvent.keyDown(document.body, { key: "k", metaKey: true }),
      field: () => screen.findByRole<HTMLInputElement>("combobox"),
    },
  ])(
    "opens the control of a value the server cannot use once $over typed in is closed",
    async ({ open, field }) => {
      const api = shop();
      openQuestion(api, NEW_SQL);
      // The refusal of the variable comes late.
      const late = new Gate();
      late.close();
      vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
        const reply = await api.fetch(url, init);
        if (!String(url).endsWith("/run")) return reply;
        await late.pass(init?.signal);
        const refused = refuse(400, "invalid-query", "Status cannot be used here.", {
          tag: "status",
        });
        return Response.json(refused.body, { status: refused.status });
      });
      const user = userEvent.setup();
      type(await sqlEditor(), "SELECT id, total FROM orders [[WHERE status = {{status}}]]");
      await waitFor(() => expect(tagLabels()).toEqual(["Status"]));
      await user.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => expect(api.runs).toHaveLength(1));
      act(open);
      const typed = await field();
      await user.type(typed, "Paid ");

      // The refusal comes in the middle of the words: the rest goes where they began.
      late.release();
      await screen.findByText("Status cannot be used here.");
      await user.keyboard("orders");
      expect(typed.value).toBe("Paid orders");
      expect(screen.queryByRole("dialog", { name: "Status" })).toBeNull();

      await user.keyboard("{Escape}");
      expect(await screen.findByRole("dialog", { name: "Status" })).toBeDefined();
      // Once for each refusal: opening and closing something else does not ask again.
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      act(open);
      await field();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    },
  );

  it("marks as an optional clause only brackets around a tag: an index by an array is the text's", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const view = await sqlEditor();
    type(view, "SELECT a[[1]], b[[2]] AS x FROM orders WHERE 1 = 1 [[AND total > {{least}}]]");
    await waitFor(() => expect(tagLabels()).toEqual(["Least"]));
    const marked = () =>
      [...document.querySelectorAll(".sql-editor__clause")].map((each) => each.textContent);
    // The two around the tag, not the four of the indexes.
    await waitFor(() => expect(marked()).toEqual(["[[", "]]"]));
  });

  it("keeps a tag's settings while its name stays in the text, and its values exactly", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id, total FROM orders WHERE id = {{id}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Id"]));

    await user.click(tagHead("Id"));
    await user.click(screen.getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Number" }));
    await user.type(screen.getByRole("textbox", { name: "Label" }), "Order");
    await waitFor(() => expect(tagHead("Order").textContent).toContain("Number"));

    // Typing elsewhere keeps it as set.
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " LIMIT 5");
    await waitFor(() => expect(tagHead("Order").textContent).toContain("Number"));

    // A number past what a double holds is sent as its digits.
    await user.click(screen.getByRole("button", { name: "Run" }));
    const control = await screen.findByRole("dialog", { name: "Order" });
    await user.type(within(control).getByRole("combobox"), `${LONG}{Enter}`);
    await user.click(within(control).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ id: LONG }));
    expect(lastRun(api)?.sql?.tags).toEqual([
      { name: "id", kind: "value", type: "number", displayName: "Order" },
    ]);

    // Renamed in the text, it is a new tag, with a new tag's settings.
    change(view, "{{id}}", "{{order_id}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Order id"]));
    expect(tagHead("Order id").textContent).toContain("Text");

    // Named back, it is what it was set to be.
    change(view, "{{order_id}}", "{{id}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Order"]));
    expect(tagHead("Order").textContent).toContain("Number");
  });

  it("sends a default as absent, and a value cleared as cleared", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id FROM orders [[WHERE status = {{status}}]]");
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));

    // A default, given in the tag's settings.
    await user.click(tagHead("Status"));
    await user.click(screen.getByRole("button", { name: /^None/ }));
    const defaults = await screen.findByRole("dialog", { name: "Default" });
    await user.type(within(defaults).getByRole("combobox"), "paid{Enter}");

    // Run: the default is the server's to apply, so nothing is sent for it.
    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.parameters).toEqual({});
    expect(lastRun(api)?.sql?.tags).toEqual([
      { name: "status", kind: "value", type: "text", default: "paid" },
    ]);

    // Cleared, it is sent as cleared, and the optional clause goes.
    await user.click(chip("Status"));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Status" })).getByRole("button", {
        name: "Clear",
      }),
    );
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(lastRun(api)?.parameters).toEqual({ status: null });
  });

  it("marks a problem in the template once typing rests, and says it under the editor", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const view = await sqlEditor();
    type(view, "SELECT id FROM orders [[WHERE status = {{status}}");
    const problems = await screen.findByRole("list", { name: "Problems" });
    expect(problems.textContent).toBe("Error: An optional clause `[[` is not closed with `]]`.");
    // Drawn in pieces where other marks meet it.
    const marked = [...document.querySelectorAll(".sql-editor__problem")]
      .map((piece) => piece.textContent)
      .join("");
    expect(marked).toBe("[[WHERE");
    expect(screen.getByRole("button", { name: "Save" }).hasAttribute("disabled")).toBe(true);

    type(view, "]]");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Problems" })).toBeNull());
    expect(document.querySelector(".sql-editor__problem")).toBeNull();
  });

  it("says quietly what a run waits for, and in the server's words what it refuses", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id FROM orders [[WHERE status = {{status}}]]");
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));
    await user.click(tagHead("Status"));
    await user.click(screen.getByRole("switch", { name: "Required" }));
    await waitFor(() => expect(tagHead("Status").textContent).toContain("required"));

    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("dialog", { name: "Status" })).toBeDefined();
    await user.keyboard("{Escape}");
    expect(screen.getByText("Status needs a value")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.runs).toHaveLength(0);

    change(view, "[[WHERE status = {{status}}]]", "; SELECT 2");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Variables" })).toBeNull());
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(
      await within(await answer()).findByText(
        "Run one statement at a time: this text holds more than one. Remove the extra statements, or the semicolon between them.",
      ),
    ).toBeDefined();

    // The grant taken away while the page is open: the server's words.
    api.datasource = {
      ...datasource,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: false },
    };
    change(view, "; SELECT 2", "");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(
      await within(await answer()).findByText(
        "You may build questions on this data source, but not write SQL on it or build on questions written in SQL.",
      ),
    ).toBeDefined();
  });

  it("runs the text selected, and goes to the place an error names in it", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT 1 AS one;\nSELECT nme FROM orders");
    const from = view.state.doc.toString().indexOf("SELECT nme");
    view.dispatch({ selection: EditorSelection.range(from, view.state.doc.length) });
    const button = await screen.findByRole("button", { name: "Run selection" });

    api.answer = () => ({
      code: "query-failed",
      message: "The data source could not run this query.",
      details: { databaseMessage: "no such column: nme", position: 7 },
    });
    await user.click(button);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)).toMatchObject({ fresh: true, sql: { text: "SELECT nme FROM orders" } });

    const alert = await within(await answer()).findByRole("alert");
    expect(within(alert).getByText("The data source could not run this query.")).toBeDefined();
    expect(within(alert).getByText("no such column: nme")).toBeDefined();
    expect(document.querySelector(".sql-editor__problem")?.textContent).toBe("nme");
    await user.click(within(alert).getByRole("button", { name: "Go to the place in the SQL" }));
    expect(view.state.selection.main.head).toBe(from + 7);
    expect(view.hasFocus).toBe(true);
  });

  it("draws an answer out of date once the text changes, and can stop a run", async () => {
    const api = shop();
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id, total FROM orders");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await within(await answer()).findByText("120")).toBeDefined();
    expect(document.querySelector(".question-result__stage[data-stale]")).toBeNull();

    type(view, " LIMIT 1");
    await waitFor(() =>
      expect(document.querySelector(".question-result__stage[data-stale]")).not.toBeNull(),
    );

    api.runsGate.close();
    await user.click(screen.getByRole("button", { name: "Run" }));
    await user.click(await within(await answer()).findByRole("button", { name: "Cancel" }));
    expect(
      await within(await answer()).findByText(
        "Stopped: this answer is from before your last change.",
      ),
    ).toBeDefined();
    api.runsGate.release();
    await user.click(within(await answer()).getByRole("button", { name: "Run" }));
    await waitFor(() =>
      expect(document.querySelector(".question-result__stage[data-stale]")).toBeNull(),
    );
    expect(lastRun(api)).toMatchObject({
      fresh: true,
      sql: { text: "SELECT id, total FROM orders LIMIT 1" },
    });
  });

  it("keeps what was typed through a reload of the tab", async () => {
    const api = shop();
    const tab = openQuestion(api, NEW_SQL);
    const view = await sqlEditor();
    const address = () => (tab.router.state.location.search as { q?: string }).q;
    const empty = address();
    type(view, "SELECT id FROM orders WHERE status = {{status}}");
    // The address names the draft once typing rests, and typing goes on in the same editor.
    await waitFor(() => expect(address()).not.toBe(empty));
    expect(view.dom.isConnected).toBe(true);
    expect(view.hasFocus).toBe(true);
    const q = address();
    tab.unmount();

    openQuestion(api, `${NEW_SQL}&q=${q}`, { reload: true });
    const again = await sqlEditor();
    expect(again.state.doc.toString()).toBe("SELECT id FROM orders WHERE status = {{status}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));
  });

  it("saves as a question, with its text and tags", async () => {
    const api = shop();
    const tab = openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id FROM orders [[WHERE status = {{status}}]]");
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));

    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Orders by status");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.query).toEqual({
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "SELECT id FROM orders [[WHERE status = {{status}}]]",
      tags: [{ name: "status", kind: "value", type: "text" }],
    });
    await waitFor(() => expect(tab.router.state.location.pathname).toMatch(/^\/question\/0193b/));
    // The dialog held the keyboard until then. It is on the page now, and not in the SQL.
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("main")));
    await user.keyboard("x");
    expect((await sqlEditor()).state.doc.toString()).toBe(
      "SELECT id FROM orders [[WHERE status = {{status}}]]",
    );
  });
});

describe("the values of a SQL question's variables", () => {
  useBoxes(1200, 800);

  const TEXT = "SELECT id, total FROM orders WHERE status = {{status}}";
  const unset = (): NativeQuery => ({
    ...byStatus(),
    tags: [{ name: "status", kind: "value", type: "text" }],
  });

  /** A new query of a status, with "paid" given and run. */
  async function ran() {
    const api = shop();
    const tab = openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    type(await sqlEditor(), TEXT);
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Status" });
    await user.keyboard("paid{Enter}");
    await within(await answer()).findByText("120");
    return { api, tab, user };
  }

  async function saveAs(user: ReturnType<typeof userEvent.setup>, name: string, leaveOut = false) {
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Save question" }));
    const starts = dialog.getByRole<HTMLInputElement>("checkbox", {
      name: "Status starts as paid",
    });
    if (leaveOut) await user.click(starts);
    await user.type(dialog.getByRole("textbox", { name: "Name" }), name);
    await user.click(dialog.getByRole("button", { name: "Save" }));
  }

  it("open a saved question that has none for one it needs on a quiet line, and nothing runs", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", unset()));
    // The question is read before its data source, whose language tells what its text needs.
    const sources = api.wire.hold("GET", /\/datasources$/);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    expect(await screen.findByRole("textbox", { name: "Question name" })).toBeDefined();
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(api.runs).toHaveLength(0);
    sources.end();
    expect(await within(await answer()).findByText("Status needs a value")).toBeDefined();
    expect(chip("Status").dataset.missing).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Longer than a page rests before it runs what it asks.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    expect(api.runs).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Choose a value" }));
    await screen.findByRole("dialog", { name: "Status" });
    await user.keyboard("paid{Enter}");
    expect(await within(await answer()).findByText("120")).toBeDefined();
    expect(api.runs).toMatchObject([{ questionId: ID, parameters: { status: "paid" } }]);
  });

  it("are taken by Run as typed, or keep the caret where they are not finished", async () => {
    const api = shop();
    api.questions.set(
      ID,
      savedQuestion(ID, "Large orders", {
        ...byStatus(),
        text: "SELECT id, total FROM orders [[WHERE total > {{least}}]]",
        tags: [{ name: "least", kind: "value", type: "number" }],
      }),
    );
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    await within(await answer()).findByText("120");
    await user.click(chip("Least"));
    const control = within(await screen.findByRole("dialog", { name: "Least" }));
    const field = control.getByRole("combobox");
    await user.type(field, "12x");
    const run = await screen.findByRole("button", { name: "Run" });
    await user.click(run);
    expect(control.getByRole("alert").textContent).toMatch(/fits this filter/);
    expect(document.activeElement).toBe(field);
    expect(api.runs).toHaveLength(1);
    await user.keyboard("{Backspace}");
    await user.click(run);
    await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ least: "12" }));
    expect(api.runs).toHaveLength(2);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Escape drops what was typed: Run does not bring it back.
    await user.click(chip("Least"));
    await screen.findByRole("dialog", { name: "Least" });
    await user.keyboard("3");
    await user.keyboard("{Escape}");
    await user.click(run);
    await waitFor(() => expect(api.runs).toHaveLength(3));
    expect(lastRun(api)?.parameters).toEqual({ least: "12" });
  });

  it("are asked for in the field itself on a phone, and close what asked for them", async () => {
    const { happyDOM } = window as Window & {
      happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
    };
    happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const api = shop();
      api.questions.set(ID, savedQuestion(ID, "Orders by status", unset()));
      openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Run" }));
      const sheet = await screen.findByRole("dialog", { name: "Status" });
      const field = within(sheet).getByRole("combobox");
      await waitFor(() => expect(document.activeElement).toBe(field));
      await user.keyboard("paid{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ status: "paid" }));
    } finally {
      happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });

  /** A saved question whose Status has "paid", with an Area added that has "North". */
  async function withArea() {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const view = await sqlEditor();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " AND area = {{area}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Status", "Area"]));
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Area" });
    await user.keyboard("North{Enter}");
    await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ area: "North" }));
    return { api, tab, user, view };
  }
  const startsAs = (area: string) => ({
    tags: [
      { name: "status", default: "paid" },
      { name: "area", default: area },
    ],
  });
  const saveChanges = () => screen.getByRole("button", { name: "Save changes" });
  /** Another value typed for the area, and not applied. */
  async function typeArea(user: ReturnType<typeof userEvent.setup>, value: string) {
    await user.click(chip("Area"));
    const control = within(await screen.findByRole("dialog", { name: "Area" }));
    await user.type(control.getByRole("combobox"), value);
  }

  it("leave nothing in the question where a save fails: the next one sends what they are then", async () => {
    const { api, user } = await withArea();
    const recover = api.wire.failWhile("PATCH", /questions\/[^/]+$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await user.click(saveChanges());
    expect(await screen.findByText("Novi could not save your changes")).toBeDefined();
    recover();
    await typeArea(user, "South{Enter}");
    await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ area: "South" }));
    await user.click(saveChanges());
    expect(await screen.findByText("Area starts as South")).toBeDefined();
    expect(api.updates).toHaveLength(1);
    expect(api.questions.get(ID)?.query).toMatchObject(startsAs("South"));
  });

  it("come into a question changed while it was saved, and are no change of their own", async () => {
    const { api, user, view } = await withArea();
    const held = api.wire.hold("PATCH", /questions\/[^/]+$/);
    await user.click(saveChanges());
    await waitFor(() => expect(held.count()).toBe(1));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " LIMIT 10");
    // Longer than typing takes to rest: the draft has it before the save is answered.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    held.end();
    expect(await screen.findByText("Area starts as North")).toBeDefined();
    await waitFor(() => expect(saveChanges().getAttribute("aria-busy")).toBeNull());
    await user.click(saveChanges());
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]).toMatchObject({
      revision: 2,
      query: { text: expect.stringMatching(/LIMIT 10$/), ...startsAs("North") },
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
  });

  it("come into a variable changed otherwise while it was saved, and into the steps Undo keeps", async () => {
    const { api, user, view } = await withArea();
    await user.click(tagHead("Area"));
    const label = () => within(variables()).getByRole("textbox", { name: "Label" });
    await user.type(label(), "Town");
    const held = api.wire.hold("PATCH", /questions\/[^/]+$/);
    await user.click(saveChanges());
    await waitFor(() => expect(held.count()).toBe(1));
    await user.click(within(variables()).getByRole("switch", { name: "Required" }));
    held.end();
    expect(await screen.findByText("Town starts as North")).toBeDefined();
    await waitFor(() => expect(saveChanges().getAttribute("aria-busy")).toBeNull());
    await user.click(saveChanges());
    await waitFor(() => expect(api.updates).toHaveLength(2));
    const area = (at: number) => {
      const { query } = api.updates[at] as { query: NativeQuery };
      return query.tags.find((tag) => tag.name === "area");
    };
    const first = { name: "area", kind: "value", type: "text", default: "North" };
    expect(area(1)).toEqual({ ...first, displayName: "Town", required: true });

    // Back past the save, to the variable as it was before it was given a label.
    const undo = screen.getByRole("button", { name: "Undo" });
    // One for the switch, and one for each letter.
    for (const _ of ["Required", ..."Town"]) await user.click(undo);
    await waitFor(() => expect(tagLabels()).toEqual(["Status", "Area"]));
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(3));
    expect(area(2)).toEqual(first);
    expect(view.state.doc.toString()).toContain("{{area}}");
  });

  it.each([
    ["though that was cleared", false],
    ["though it was cleared and the variable taken out until then", true],
  ])(
    "stay away from a variable given a default of its own while it was saved, %s",
    async (_, out) => {
      const { api, user, view } = await withArea();
      await user.click(tagHead("Area"));
      const usual = async (now: RegExp) => {
        await user.click(within(variables()).getByRole("button", { name: now }));
        return within(await screen.findByRole("dialog", { name: "Default" }));
      };
      const held = api.wire.hold("PATCH", /questions\/[^/]+$/);
      await user.click(saveChanges());
      await waitFor(() => expect(held.count()).toBe(1));
      await user.type((await usual(/^None/)).getByRole("combobox"), "South{Enter}");
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Default" })).toBeNull());
      await user.click((await usual(/^South/)).getByRole("button", { name: "Clear" }));
      const named = async (from: string, to: string, label: string) => {
        change(view, `{{${from}}}`, `{{${to}}}`);
        await waitFor(() => expect(tagLabels()).toEqual(["Status", label]));
        // Longer than typing takes to rest: the draft has the new name.
        await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
      };
      if (out) await named("area", "city", "City");
      held.end();
      expect(await screen.findByText("Area starts as North")).toBeDefined();
      if (out) await named("city", "area", "Area");
      // None is a change of the person's own, over what the save made.
      await waitFor(() => expect(saveChanges().getAttribute("aria-busy")).toBeNull());
      await user.click(saveChanges());
      await waitFor(() => expect(api.updates).toHaveLength(2));
      expect(api.updates[0]?.query).toMatchObject(startsAs("North"));
      const { query } = api.updates[1] as { query: NativeQuery };
      expect(query.tags.find(({ name }) => name === "area")).toEqual({
        name: "area",
        kind: "value",
        type: "text",
      });
    },
  );

  it("come back with a variable taken out while it was saved, and typed again", async () => {
    const { api, user, view } = await withArea();
    const held = api.wire.hold("PATCH", /questions\/[^/]+$/);
    await user.click(saveChanges());
    await waitFor(() => expect(held.count()).toBe(1));
    change(view, " AND area = {{area}}", "");
    await waitFor(() => expect(tagLabels()).toEqual(["Status"]));
    // Longer than typing takes to rest: the draft is without it when the save is answered.
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
    held.end();
    expect(await screen.findByText("Area starts as North")).toBeDefined();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " AND {{area}} = area");
    await waitFor(() => expect(tagLabels()).toEqual(["Status", "Area"]));
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(2));
    expect(api.updates[1]?.query).toMatchObject(startsAs("North"));
  });

  it("are no default for a variable that has its own by then, or takes no such value", () => {
    const sent = unset();
    const starts = startsOf(sent, { status: "paid" }, "UTC");
    const [tag] = sent.tags;
    if (!tag) throw new Error("No variable.");
    const own = { ...sent, tags: [{ ...tag, default: "shipped" }] };
    const number = { ...sent, tags: [{ ...tag, type: "number" as const }] };
    expect(withStarts(own, starts, sent)).toEqual(own);
    expect(withStarts(number, starts, sent)).toEqual(number);
  });

  it.each(["Add to dashboard", "Make a copy"])(
    "stay typed as the menu opens, and are taken by its %s",
    async (entry) => {
      const api = shop();
      api.questions.set(
        ID,
        savedQuestion(ID, "Large orders", {
          ...byStatus(),
          text: "SELECT id, total FROM orders [[WHERE total > {{least}}]]",
          tags: [{ name: "least", kind: "value", type: "number" }],
        }),
      );
      openQuestion(api, `/question/${ID}`);
      const user = userEvent.setup();
      await within(await answer()).findByText("120");
      await user.click(chip("Least"));
      const control = within(await screen.findByRole("dialog", { name: "Least" }));
      const field = control.getByRole<HTMLInputElement>("combobox");
      await user.type(field, "12x");
      const choose = async (name: string) => {
        // The page beside an open control is not hidden, and beside an open menu it is.
        await user.click(await screen.findByRole("button", { name: "More" }));
        await user.click(await screen.findByRole("menuitem", { name }));
      };
      await choose(entry);
      await waitFor(() => expect(document.activeElement).toBe(field));
      expect(field.value).toBe("12x");
      expect(control.getByRole("alert").textContent).toMatch(/fits this filter/);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(screen.getAllByRole("dialog")).toHaveLength(1);

      await user.keyboard("{Backspace}");
      await user.click(screen.getByRole("button", { name: "More" }));
      await screen.findByRole("menu");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(field.value).toBe("12");
      expect(lastRun(api)?.parameters).toEqual({});
      await choose(entry);
      const name = entry === "Make a copy" ? "Copy “Large orders”" : entry;
      expect(await screen.findByRole("dialog", { name })).toBeDefined();
      await waitFor(() => expect(lastRun(api)?.parameters).toEqual({ least: "12" }));
    },
  );

  it("count as typed for every save, and one that is no value yet keeps the caret and saves nothing", async () => {
    const { api, user } = await withArea();
    await typeArea(user, "South");
    await user.click(saveChanges());
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates[0]?.query).toMatchObject(startsAs("South"));
    expect(chip("Area").textContent).toContain("South");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());

    // Saved for the first time: the dialog says the value just taken.
    cleanup();
    const first = shop();
    openQuestion(first, NEW_SQL);
    type(await sqlEditor(), "SELECT id FROM orders WHERE total > {{least}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Least"]));
    await user.click(tagHead("Least"));
    await user.click(within(variables()).getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Number" }));
    await user.click(chip("Least"));
    const field = within(await screen.findByRole("dialog", { name: "Least" })).getByRole(
      "combobox",
    );
    await user.type(field, "12x");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.queryByRole("dialog", { name: "Save question" })).toBeNull();
    expect(document.activeElement).toBe(field);
    await user.keyboard("{Backspace}");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Save question" }));
    expect(dialog.getByRole("checkbox", { name: "Least starts as 12" })).toBeDefined();
  });

  it("typed and run on a saved question ask the database once, past what is kept", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await within(await answer()).findByText("120");
    for (const [value, sent] of [
      ["shipped", { status: "shipped" }],
      ["paid", {}],
    ] as const) {
      const before = api.runs.length;
      await user.click(chip("Status"));
      const control = within(await screen.findByRole("dialog", { name: "Status" }));
      await user.type(control.getByRole("combobox"), `{Backspace}${value}`);
      await user.click(screen.getByRole("button", { name: "Run" }));
      await waitFor(() => expect(chip("Status").textContent).toContain(value));
      // Longer than a page rests before it runs what it asks.
      await act(() => new Promise((resolve) => setTimeout(resolve, 700)));
      expect(api.runs.slice(before)).toMatchObject([
        { questionId: ID, parameters: sent, fresh: true },
      ]);
    }
  });

  it("are what a copy saved as new starts with, and the question it was made from is as it was", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", unset()));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Choose a value" }));
    await screen.findByRole("dialog", { name: "Status" });
    await user.keyboard("paid{Enter}");
    await within(await answer()).findByText("120");
    const view = await sqlEditor();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " LIMIT 10");
    await user.click(await screen.findByRole("button", { name: "Save as new" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Save as a new question" }));
    expect(dialog.getByRole("checkbox", { name: "Status starts as paid" })).toBeDefined();
    await user.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.query).toMatchObject({ tags: [{ name: "status", default: "paid" }] });
    expect(api.updates).toHaveLength(0);
  });

  it("are what the question starts with from its first save, and its answer stays on screen", async () => {
    const { api, tab, user } = await ran();
    const held = new Gate();
    held.close();
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if (/questions\/[^/]+\/run$/.test(String(url))) await held.pass(init?.signal);
      return api.fetch(url, init);
    });
    await saveAs(user, "Paid orders");
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.query).toMatchObject({ tags: [{ name: "status", default: "paid" }] });
    await waitFor(() => expect(tab.router.state.location.pathname).toMatch(/^\/question\/0193b/));
    // The question's own page, before its first run is answered.
    expect(await screen.findByRole("textbox", { name: "Question name" })).toBeDefined();
    const shown = await answer();
    expect(within(shown).getByText("120")).toBeDefined();
    expect(shown.querySelector("[data-stale]")).toBeNull();
    expect(chip("Status").textContent).toContain("paid");
    held.release();
    await waitFor(() =>
      expect(lastRun(api)).toMatchObject({ questionId: expect.any(String), parameters: {} }),
    );
  });

  it("stay on the page of a question saved without them, which starts with none", async () => {
    const { api, user } = await ran();
    await saveAs(user, "Orders by status", true);
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.query).toMatchObject({ tags: [{ name: "status" }] });
    expect(JSON.stringify(api.created[0]?.query)).not.toContain("default");
    await screen.findByRole("textbox", { name: "Question name" });
    await waitFor(() =>
      expect(lastRun(api)).toMatchObject({
        questionId: expect.any(String),
        parameters: { status: "paid" },
      }),
    );
  });

  it("become defaults with Save changes for a variable that is new, and for no other", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", unset()));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Choose a value" }));
    await screen.findByRole("dialog", { name: "Status" });
    await user.keyboard("paid{Enter}");
    await within(await answer()).findByText("120");
    const view = await sqlEditor();
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " AND area = {{area}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Status", "Area"]));
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Area" });
    await user.keyboard("North{Enter}");
    await waitFor(() =>
      expect(lastRun(api)?.parameters).toEqual({ status: "paid", area: "North" }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Area starts as North")).toBeDefined();
    expect(api.updates.at(-1)?.query).toMatchObject({
      tags: [
        { name: "status", kind: "value", type: "text" },
        { name: "area", default: "North" },
      ],
    });
    expect(JSON.stringify(api.updates.at(-1)?.query)).not.toContain('"paid"');
    // Both are still set, and the answer is the question's.
    await waitFor(() => expect(lastRun(api)).toMatchObject({ questionId: ID }));
    expect(lastRun(api)?.parameters).toEqual({ status: "paid" });
    expect(chip("Area").textContent).toContain("North");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("a SQL query started in a collection", () => {
  useBoxes(1200, 800);

  it("is offered to be saved there", async () => {
    const api = shop();
    openQuestion(api, `${NEW_SQL}&collection=${OTHER_COLLECTION_ID}`);
    const user = userEvent.setup();
    type(await sqlEditor(), "SELECT id FROM orders");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    const place = within(dialog).getByRole("button", { name: /Where it goes/ });
    await waitFor(() => expect(place.textContent).toContain("Sales"));
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Order ids");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]?.collectionId).toBe(OTHER_COLLECTION_ID);
  });
});

describe("a saved SQL question", () => {
  useBoxes(1200, 800);

  it("opens in the editor and runs as saved; Save meets someone else's newer revision", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const view = await sqlEditor();
    expect(view.state.doc.toString()).toBe(byStatus().text);
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)).toMatchObject({ questionId: ID, parameters: {} });
    expect(await within(await answer()).findByText("120")).toBeDefined();

    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " LIMIT 10");
    const save = await screen.findByRole("button", { name: "Save changes" });
    api.saveAsSomeoneElse(ID, { name: "Theirs" });
    // Typed just before Save, without a rest: it is saved too.
    type(view, " OFFSET 5");
    await user.click(save);
    expect(
      await screen.findByRole("dialog", { name: "Someone else saved this question" }),
    ).toBeDefined();
    expect(api.updates.at(-1)).toMatchObject({
      revision: 1,
      query: { text: `${byStatus().text} LIMIT 10 OFFSET 5` },
    });
  });

  it("stays when the data sources cannot be read again, and says so with Retry", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    const tab = openQuestion(api, `/question/${ID}`);
    const view = await sqlEditor();
    expect(await within(await answer()).findByText("120")).toBeDefined();
    const recover = api.wire.failWhile("GET", /\/api\/v1\/datasources$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    await act(() => tab.queryClient.refetchQueries({ queryKey: apiKey(datasourceRoutes.list) }));
    await screen.findByText("Novi could not read this page again.");
    expect(view.dom.isConnected).toBe(true);
    recover();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(screen.queryByText("Novi could not read this page again.")).toBeNull(),
    );
  });

  it("changes nothing until something is changed: no step to undo, no address", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    const tab = openQuestion(api, `/question/${ID}`);
    await sqlEditor();
    expect(await within(await answer()).findByText("120")).toBeDefined();
    // Longer than typing takes to rest.
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(screen.getByRole("button", { name: "Undo" }).hasAttribute("disabled")).toBe(true);
    expect((tab.router.state.location.search as { q?: string }).q).toBeUndefined();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("runs the text typed, not the question as saved, when Run comes straight after typing", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", byStatus()));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    const view = await sqlEditor();
    await waitFor(() => expect(api.runs).toHaveLength(1));
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length) });
    type(view, " LIMIT 10");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(lastRun(api)).toMatchObject({
      questionId: null,
      sql: { text: `${byStatus().text} LIMIT 10` },
      // Its columns then have the names a chart saved over the question finds them by.
      draftOf: ID,
    });
  });

  it("shows someone who may not write SQL its answer and controls, and its text only to read", async () => {
    const api = shop();
    api.datasource = {
      ...datasource,
      access: { sourceLevel: "view", canQuery: false, canWriteNative: false },
    };
    const question: Question = {
      ...savedQuestion(ID, "Orders by status", byStatus()),
      actions: {
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: false,
        delete: false,
      },
      canEditQuery: false,
    };
    api.questions.set(ID, question);
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    expect(await within(await answer()).findByText("120")).toBeDefined();
    expect(screen.queryByRole("textbox", { name: "SQL" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();

    await user.click(chip("Status"));
    const control = await screen.findByRole("dialog", { name: "Status" });
    await user.type(within(control).getByRole("combobox"), "{Backspace}{Backspace}shipped{Enter}");
    await user.click(within(control).getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(lastRun(api)).toMatchObject({ questionId: ID, parameters: { status: "shipped" } }),
    );

    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "View the SQL" }));
    const dialog = await screen.findByRole("dialog", { name: "SQL" });
    expect(within(dialog).getByText(byStatus().text)).toBeDefined();
  });
});

describe("a built question", () => {
  useBoxes(1200, 800);

  it("can be copied as SQL, which is its own from then on", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders", ordersQuery()));
    const tab = openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "View the SQL" }));
    const dialog = await screen.findByRole("dialog", { name: "SQL" });
    expect(
      await within(dialog).findByText("A copy in SQL no longer follows this question."),
    ).toBeDefined();
    await user.click(within(dialog).getByRole("button", { name: "Edit as SQL" }));

    const view = await sqlEditor();
    expect(tab.router.state.location.pathname).toBe("/question/new");
    expect(view.state.doc.toString()).toBe(
      'SELECT "orders"."id" FROM "orders" WHERE "orders"."status" = {{value1}}',
    );
    await waitFor(() => expect(tagLabels()).toEqual(["Value1"]));
    expect(tagHead("Value1").textContent).toContain("Text");
  });
  it("shows each input of a question over several data sources under its source, then what combines them, and offers no copy", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders", ordersQuery()));
    api.statement = () => ({
      text: 'SELECT "i1"."id", "i2"."name" FROM "i1" LEFT JOIN "i2" ON "i1"."c1" = "i2"."c0"',
      params: [],
      inputs: [
        {
          source: "Shop",
          name: "Orders",
          text: 'SELECT "id", "customer_id" FROM "orders"',
          params: [],
        },
        {
          source: "CRM",
          name: "Customers",
          text: 'SELECT "id", "name" FROM "customers" WHERE "region" = ?',
          params: ["EU"],
        },
      ],
    });
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "View the SQL" }));
    const dialog = await screen.findByRole("dialog", { name: "SQL" });
    expect(
      (await within(dialog).findAllByRole("heading")).map((heading) => heading.textContent),
    ).toEqual(["SQL", "Orders from Shop", "Customers from CRM", "Parameters", "Combined"]);
    expect(within(dialog).getByText(/FROM "i1" LEFT JOIN "i2"/)).toBeDefined();
    expect(within(dialog).queryByRole("button", { name: "Edit as SQL" })).toBeNull();
    expect(within(dialog).queryByText("A copy in SQL no longer follows this question.")).toBeNull();
  });
});

describe("who is offered SQL", () => {
  useBoxes(1200, 800);

  it("is someone who may write SQL on a data source", async () => {
    const api = shop();
    const tab = openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    await sqlEditor();
    await user.click(screen.getByRole("button", { name: "New" }));
    expect(await screen.findByRole("menuitem", { name: "SQL query" })).toBeDefined();
    await user.keyboard("{Escape}");
    tab.unmount();

    const reader = shop();
    reader.datasource = {
      ...datasource,
      access: { sourceLevel: "query", canQuery: true, canWriteNative: false },
    };
    openQuestion(reader, NEW_SQL);
    expect(await screen.findByText("You cannot write SQL on any data source")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "New" }));
    expect(await screen.findByRole("menuitem", { name: "Question" })).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "SQL query" })).toBeNull();
  });
});

describe("a data source whose engine takes more than one language", () => {
  useBoxes(1200, 800);

  it("offers them by their names, and reads tags and variables as the language does", async () => {
    const api = shop();
    api.datasource = {
      ...datasource,
      languages: [...(datasource.languages ?? []), patternLanguage],
    };
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    const choice = screen.getByRole("combobox", { name: "Language" });
    expect(choice.textContent).toContain("SQL");
    type(view, "SELECT v FROM m WHERE host =~ /{{pattern}}/ [[AND v > {{least}}]]");
    // In SQL, `/` divides: both are tags, and a variable may be a field filter.
    await waitFor(() => expect(tagLabels()).toEqual(["Pattern", "Least"]));
    await user.click(tagHead("Least"));
    await user.click(screen.getByRole("radio", { name: "Field filter" }));
    await waitFor(() => expect(tagHead("Least").textContent).toContain("Field filter"));

    // In the other, `/…/` is a pattern, which hides a tag; its variables are values.
    await user.click(choice);
    await user.click(await screen.findByRole("option", { name: "InfluxQL" }));
    await sqlEditor("InfluxQL");
    expect(screen.getByRole("heading", { name: "New InfluxQL query" })).toBeDefined();
    await waitFor(() => expect(tagLabels()).toEqual(["Least"]));
    expect(tagHead("Least").textContent).toContain("Text");
    await user.click(tagHead("Least"));
    expect(screen.queryByRole("radio", { name: "Field filter" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.sql).toMatchObject({
      language: "influxql",
      tags: [{ name: "least", kind: "value", type: "text" }],
    });
    expect(await within(await answer()).findByText("120")).toBeDefined();

    // Back in SQL, the query names it too: what it is read as is never the order of a list.
    await user.click(screen.getByRole("combobox", { name: "Language" }));
    await user.click(await screen.findByRole("option", { name: "SQL" }));
    await sqlEditor();
    await waitFor(() => expect(tagLabels()).toEqual(["Pattern", "Least"]));
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Pattern" });
    await user.keyboard("a{Enter}");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(lastRun(api)?.sql?.language).toBe("sql");
  });

  it("has a field filter typed again in a language that takes none as a value", async () => {
    const api = shop();
    api.datasource = {
      ...datasource,
      languages: [...(datasource.languages ?? []), patternLanguage],
    };
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    type(await sqlEditor(), "SELECT v FROM m WHERE host = {{host}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Host"]));
    await user.click(tagHead("Host"));
    await user.type(screen.getByRole("textbox", { name: "Label" }), "Server");
    await user.click(screen.getByRole("radio", { name: "Field filter" }));
    await waitFor(() => expect(tagHead("Server").textContent).toContain("Field filter"));
    change(await sqlEditor(), "{{host}}", "'a'");
    await waitFor(() => expect(screen.queryByRole("list", { name: "Variables" })).toBeNull());

    await user.click(screen.getByRole("combobox", { name: "Language" }));
    await user.click(await screen.findByRole("option", { name: "InfluxQL" }));
    change(await sqlEditor("InfluxQL"), "'a'", "{{host}}");
    await waitFor(() => expect(tagLabels()).toEqual(["Server"]));
    expect(tagHead("Server").textContent).toContain("Text");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("dialog", { name: "Server" });
    await user.keyboard("a{Enter}");
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.sql?.tags).toEqual([
      { name: "host", kind: "value", type: "text", displayName: "Server" },
    ]);
  });

  it("starts a new question in the language listed first, and saves its id", async () => {
    const api = shop();
    api.datasource = {
      ...datasource,
      languages: [patternLanguage, ...(datasource.languages ?? [])],
    };
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor("InfluxQL");
    type(view, "SELECT v FROM m");
    await user.click(screen.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(lastRun(api)?.sql?.language).toBe("influxql");
  });

  it("takes values only where its one language is not SQL, and offers no other", async () => {
    const api = shop();
    api.datasource = { ...datasource, languages: [patternLanguage] };
    openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor("InfluxQL");
    expect(screen.getByRole("heading", { name: "New InfluxQL query" })).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Language" })).toBeNull();
    type(view, "SELECT v FROM m WHERE host = {{host}} AND path =~ /{{not_a_tag}}/");
    await waitFor(() => expect(tagLabels()).toEqual(["Host"]));
    await user.click(tagHead("Host"));
    expect(screen.queryByRole("radio", { name: "Field filter" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Type" })).toBeDefined();
  });
});

describe("a question in a language its data source does not take", () => {
  useBoxes(1200, 800);

  it("is none saved before languages had ids, on any engine of the fixtures", () => {
    // Such a question names no language, and was read in its engine's first; it is read in
    // `sql` now, which every engine that takes questions written by hand lists first.
    const stored = querySchema.parse({
      type: "native",
      version: 1,
      datasourceId: DATASOURCE,
      text: "SELECT 1",
      tags: [],
    });
    const taking = ENGINES.filter((each) => each.languages.length > 0);
    expect(taking.length).toBeGreaterThan(5);
    for (const each of taking) {
      expect({ engine: each.id, read: stored.type === "native" && stored.language }).toEqual({
        engine: each.id,
        read: each.languages[0]?.id,
      });
    }
  });

  /** `byStatus` in InfluxQL, which the sample data's engine does not take. */
  const inInfluxql = (): NativeQuery => ({ ...byStatus(), language: "influxql" });

  it("says so, shows its text, runs nothing, and saves the language chosen from the source's", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", inInfluxql()));
    // The two are asked for together, and a question answered first runs before its source is
    // known: the server refuses that run.
    const sources = api.wire.hold("GET", /\/datasources$/);
    const question = api.wire.hold("GET", new RegExp(`/questions/${ID}$`));
    openQuestion(api, `/question/${ID}`);
    await waitFor(() => expect([sources.count(), question.count()]).toEqual([1, 1]));
    sources.end();
    await sources.landed();
    question.end();
    const user = userEvent.setup();
    expect(
      await screen.findByText(
        "Sample data does not take questions written in “influxql”. Choose a language it takes to edit and run this one.",
      ),
    ).toBeDefined();
    expect(screen.getByText(byStatus().text)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "View the SQL" })).toBeNull();
    // Longer than a run takes to start.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(api.runs).toHaveLength(0);

    await user.click(screen.getByRole("combobox", { name: "Language" }));
    await user.click(await screen.findByRole("option", { name: "SQL" }));
    const view = await sqlEditor();
    expect(view.state.doc.toString()).toBe(byStatus().text);
    expect(api.runs).toHaveLength(0);
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.updates).toHaveLength(1));
    expect(api.updates.at(-1)?.query).toMatchObject({ language: "sql", text: byStatus().text });
  });

  it("shows someone who may not write queries on the source its text, and runs nothing", async () => {
    const api = shop();
    api.datasource = {
      ...datasource,
      access: { sourceLevel: "view", canQuery: false, canWriteNative: false },
    };
    api.questions.set(ID, savedQuestion(ID, "Orders by status", inInfluxql()));
    openQuestion(api, `/question/${ID}`);
    expect(
      await screen.findByText(
        "Sample data does not take questions written in “influxql”, so this one does not run.",
      ),
    ).toBeDefined();
    expect(screen.getByText(byStatus().text)).toBeDefined();
    expect(screen.queryByRole("combobox", { name: "Language" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(api.runs).toHaveLength(0);
  });

  it("reads one saved naming no language as SQL, so a source whose engine has none says so", async () => {
    const api = shop();
    // Its engine changed under it to one whose only language is InfluxQL.
    api.datasource = { ...datasource, languages: [patternLanguage] };
    const { language: _language, ...named } = byStatus();
    api.questions.set(ID, savedQuestion(ID, "Orders by status", named as NativeQuery));
    openQuestion(api, `/question/${ID}`);
    const user = userEvent.setup();
    expect(
      await screen.findByText(
        "Sample data does not take questions written in “sql”. Choose a language it takes to edit and run this one.",
      ),
    ).toBeDefined();
    await user.click(screen.getByRole("combobox", { name: "Language" }));
    await user.click(await screen.findByRole("option", { name: "InfluxQL" }));
    await sqlEditor("InfluxQL");
    expect(api.runs).toHaveLength(0);
  });
});

describe("a SQL question saved from the editor", () => {
  useBoxes(1200, 800);

  it("is known by its columns once run as saved, and is offered as data and to join", async () => {
    const api = shop();
    const tab = openQuestion(api, NEW_SQL);
    const user = userEvent.setup();
    const view = await sqlEditor();
    type(view, "SELECT id, total FROM orders");
    await user.click(screen.getByRole("button", { name: "Run" }));
    expect(await within(await answer()).findByText("120")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Save" }));
    const dialog = await screen.findByRole("dialog", { name: "Save question" });
    await user.type(within(dialog).getByRole("textbox", { name: "Name" }), "Totals in SQL");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(tab.router.state.location.pathname).toMatch(/^\/question\/0193b/));
    const id = tab.router.state.location.pathname.split("/").at(-1) ?? "";
    // Opened as saved, it runs with no values: the run the server keeps its columns from.
    await waitFor(() => expect(api.runs.at(-1)).toMatchObject({ questionId: id, parameters: {} }));
    await waitFor(() => expect(api.questions.get(id)?.resultColumns).toHaveLength(2));
    tab.unmount();

    // The data a new question starts from.
    const start = openQuestion(api, "/question/new");
    const saved = await screen.findByRole("group", { name: "Saved questions" });
    const option = within(saved).getByRole("option", { name: /^Totals in SQL/ });
    expect(option.textContent).not.toContain("Run it first.");
    await user.click(option);
    await screen.findByRole("button", { name: "Data: Totals in SQL" });
    start.unmount();

    // Data from another table, on a question of Orders.
    const orders = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
    openQuestion(api, orders);
    await screen.findByRole("button", { name: "Data: Orders" });
    await user.click(await screen.findByRole("button", { name: "Add to the question" }));
    const popover = await screen.findByRole("dialog", { name: "Add" });
    await user.click(within(popover).getByRole("option", { name: "Data from another table" }));
    const joinable = await within(popover).findByRole("group", { name: "Saved questions" });
    const offered = within(joinable).getByRole("option", { name: /^Totals in SQL/ });
    expect(offered.textContent).not.toContain("Run it first.");
  });
});
