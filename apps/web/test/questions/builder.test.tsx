import type { Question, StructuredQuery, TableMetadata } from "@novi/core";
import { call, col, lit, questionRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { observers } from "../observers.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { DATASOURCE, datasource, ordersQuery } from "./fixtures.tsx";
import { type FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";
import { add, BIG, onOrders, ran, reviews, said, shop } from "./shop.tsx";

/**
 * The rest of the question builder, through the page over a fake as strict
 * as the server: one Add at the end of the sentence; data from another
 * table, through a key or by pairing a column of each, or from a saved
 * question; a column of one's own and a summary by formula, read, checked
 * and completed by the query library; the columns to show; and a filter on
 * the result. What the page runs is what the sentence says.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const BUILT = "0193b000-0000-7000-8000-00000000f0b1";
const WRITTEN = "0193b000-0000-7000-8000-00000000d002";
const COUNTED = "0193b000-0000-7000-8000-00000000d003";

describe("Add, at the end of the sentence", () => {
  useBoxes(1200, 800);

  it("offers every kind of part in order, and once summarized a filter on the result", async () => {
    const { api, user } = await onOrders();
    await user.click(screen.getByRole("button", { name: "Add to the question" }));
    let popover = await screen.findByRole("dialog", { name: "Add" });
    const kinds = () =>
      within(popover)
        .getAllByRole("option")
        .map((option) => option.textContent);
    expect(kinds()).toEqual([
      "Filter",
      "Summary",
      "Grouping",
      "Sort",
      "Row limit",
      "Data from another table",
      "Column of your own",
      "Which columns to show",
    ]);
    await user.click(within(popover).getByRole("option", { name: "Summary" }));
    await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));

    await user.click(screen.getByRole("button", { name: "Add to the question" }));
    popover = await screen.findByRole("dialog", { name: "Add" });
    expect(kinds()).toEqual([
      "Filter",
      "Summary",
      "Grouping",
      "Sort",
      "Row limit",
      "Data from another table",
      "Column of your own",
      "Filter on the result",
    ]);
  });
});

describe("data from another table", () => {
  useBoxes(1200, 800);

  it("through a foreign key: added at once keeping every row, its rows changed in words, undone", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Customers" }));
    await screen.findByRole("button", { name: "Data from another table: Customers" });
    await waitFor(() => expect(ran(api).stages[0]?.joins?.[0]?.strategy).toBe("left"));
    expect(said(api)).toBe("Orders with Customers");

    // Its pair is the key's, and who keeps rows is asked in words.
    expect(within(popover).getByRole("combobox", { name: "Column of Orders" }).textContent).toBe(
      "Customer ID",
    );
    expect(within(popover).getByRole("combobox", { name: "Column of Customers" }).textContent).toBe(
      "ID",
    );
    // A row of Orders matches one customer at most: nothing to say about repeated rows.
    expect(within(popover).queryByText(/more than once/)).toBeNull();
    await user.click(within(popover).getByRole("radio", { name: "Only rows that match in both" }));
    await waitFor(() => expect(said(api)).toBe("Orders with matching Customers"));
    await user.click(within(popover).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add" })).toBeNull());

    // Undo takes back the rows kept, then the join.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(said(api)).toBe("Orders with Customers"));
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(said(api)).toBe("Orders"));
  });

  it("offers only the rows to keep the data source's engine can join by", async () => {
    const api = shop();
    api.datasource = { ...datasource, joinStrategies: ["inner", "left", "right"] };
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Customers" }));
    await within(popover).findByRole("radio", { name: "Every row of Orders" });
    expect(
      within(popover).getByRole("radio", { name: "Only rows that match in both" }),
    ).toBeDefined();
    expect(within(popover).queryByRole("radio", { name: "Every row of both" })).toBeNull();
  });

  it("without a key: a column of each, the other's offered by type, and said once, at the join, which summaries it repeats rows for", async () => {
    const { api, user } = await onOrders();
    let popover = await add(user, "Summary");
    await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Reviews" }));
    await within(popover).findByRole("button", { name: "Add Reviews" });

    await user.click(within(popover).getByRole("combobox", { name: "Column of Orders" }));
    const left = await screen.findByRole("listbox", { name: "Column of Orders" });
    // Only what pairs with a column of Reviews, all of them numbers: not Status, which is text.
    expect(within(left).queryByRole("option", { name: /^Status/ })).toBeNull();
    await user.click(within(left).getByRole("option", { name: /^Customer ID/ }));
    await user.click(within(popover).getByRole("combobox", { name: "Column of Reviews" }));
    const right = await screen.findByRole("listbox", { name: "Column of Reviews" });
    // A whole number pairs with whole numbers only.
    const offered = within(right)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(offered).toEqual(expect.arrayContaining(["Customer ID", "Rating"]));
    await user.click(within(right).getByRole("option", { name: /^Customer ID/ }));

    // The query library's warning, as it gives it, before the join is added.
    const warning =
      "Reviews can match a row of Orders several times, so Count counts those rows more than once. To count each row once, join a question that summarizes Reviews instead.";
    expect(within(popover).getByRole("list", { name: "Problems" }).textContent).toBe(
      `Warning: ${warning}`,
    );
    await user.click(within(popover).getByRole("button", { name: "Add Reviews" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders with Reviews"));
    expect(ran(api).stages[0]?.joins?.[0]?.on).toEqual(
      call("=", [col("customer_id"), col("customer_id", { join: "reviews" })]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add" })).toBeNull());

    // Once, at the join: the summary it names carries nothing of its own.
    const join = screen.getByRole("button", {
      name: "Data from another table: Reviews, has a warning",
    });
    expect(screen.getByRole("button", { name: "Measure: Count" })).toBeDefined();
    await user.click(join);
    const editor = await screen.findByRole("dialog", { name: "Data from another table" });
    expect(within(editor).getAllByRole("list", { name: "Problems" })).toHaveLength(1);
    expect(within(editor).getByRole("list", { name: "Problems" }).textContent).toBe(
      `Warning: ${warning}`,
    );
  });

  it("of another data source the person may build on: listed after the question's own, paired by columns, and named in the sentence", async () => {
    const api = shop();
    const WAREHOUSE = "0193a000-0000-7000-8000-0000000000aa";
    const ARCHIVE = "0193a000-0000-7000-8000-0000000000ab";
    const events: TableMetadata = {
      ...reviews,
      id: "0193a000-0000-7000-9000-0000000000e0",
      datasourceId: WAREHOUSE,
      name: "events",
      displayName: "Events",
      fields: reviews.fields.map((field, at) => ({
        ...field,
        id: `0193a000-0000-7000-8000-0000000000e${at + 1}`,
      })),
    };
    api.others = [
      { source: { ...datasource, id: WAREHOUSE, name: "Warehouse" }, tables: [events] },
      // Seen, not queried: nothing of it to join.
      {
        source: {
          ...datasource,
          id: ARCHIVE,
          name: "Archive",
          access: { sourceLevel: "view", canQuery: false, canWriteNative: false },
        },
        tables: [{ ...events, datasourceId: ARCHIVE, displayName: "Old events" }],
      },
    ];
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    const list = within(popover).getByRole("listbox", { name: "Data" });
    const warehouse = await within(list).findByRole("group", { name: "Warehouse" });
    expect(within(list).queryByRole("group", { name: "Archive" })).toBeNull();
    expect(within(list).getByRole("group", { name: "Sample data" })).toBeDefined();
    expect(within(list).queryByRole("option", { name: /^Old events/ })).toBeNull();

    // No key leads from one data source to another: a column of each is asked for.
    await user.click(within(warehouse).getByRole("option", { name: /^Events/ }));
    await within(popover).findByRole("button", { name: "Add Events" });
    await user.click(within(popover).getByRole("combobox", { name: "Column of Orders" }));
    await user.click(
      within(await screen.findByRole("listbox", { name: "Column of Orders" })).getByRole("option", {
        name: /^Customer ID/,
      }),
    );
    await user.click(within(popover).getByRole("combobox", { name: "Column of Events" }));
    await user.click(
      within(await screen.findByRole("listbox", { name: "Column of Events" })).getByRole("option", {
        name: /^Customer ID/,
      }),
    );
    // The server refuses it over the cap on what goes in: its one sentence, as it gives it.
    const tooLarge =
      "Events has more than 100,000 values to combine. Filter it, use fewer of its columns, or summarize it in a question of its own first; or ask an administrator to raise the limit.";
    const plain = api.answer;
    api.answer = (run) =>
      run.query?.type === "structured" && run.query.stages[0]?.joins?.length
        ? { code: "query-too-large", message: tooLarge }
        : plain(run);
    await user.click(within(popover).getByRole("button", { name: "Add Events" }));
    await waitFor(() =>
      expect(ran(api).stages[0]?.joins?.[0]?.source).toEqual({
        type: "table",
        datasourceId: WAREHOUSE,
        schema: null,
        table: "events",
      }),
    );
    expect(said(api)).toBe("Orders with Events from Warehouse");
    expect(
      await screen.findByRole("button", { name: "Data from another table: Events from Warehouse" }),
    ).toBeDefined();
    const answer = screen.getByRole("region", { name: "Answer" });
    expect(await within(answer).findByText(tooLarge)).toBeDefined();
  });

  it("from a saved question, offered beside the tables, through the key to the table it reads", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Data from another table");
    const saved = await within(popover).findByRole("group", { name: "Saved questions" });
    await user.click(within(saved).getByRole("option", { name: "Big customers My items" }));
    // Its ID is Customers' ID, which Orders' Customer ID refers to: added at once.
    await screen.findByRole("button", { name: "Data from another table: Big customers" });
    expect(
      within(popover).getByRole("combobox", { name: "Column of Big customers" }).textContent,
    ).toBe("ID");
    await waitFor(() =>
      expect(ran(api).stages[0]?.joins?.[0]?.source).toEqual({ type: "question", questionId: BIG }),
    );
    expect(said(api)).toBe("Orders with Big customers");
  });

  it("in a question built on SQL whose columns are not known: the server's reason, and no column to replace", async () => {
    const api = shop();
    const reads: StructuredQuery = {
      ...ordersQuery(),
      source: { type: "question", questionId: WRITTEN },
      stages: [{ fields: [col("status")] }],
    };
    api.questions.set(WRITTEN, {
      ...savedQuestion(WRITTEN, "Refunds by hand", {
        type: "native",
        version: 1,
        datasourceId: DATASOURCE,
        language: "sql",
        text: "select status from refunds where area = {{area}}",
        tags: [{ name: "area", kind: "value", type: "text" }],
      }),
      resultColumns: [],
    });
    api.questions.set(BUILT, savedQuestion(BUILT, "Refund states", reads));
    openQuestion(api, `/question/${BUILT}`);
    expect(
      await screen.findByText(/^This is built on “Refunds by hand”, whose variable “Area” needs/),
    ).toBeDefined();
    expect(screen.queryByText(/Choose a replacement/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("from a saved question in SQL not run since it changed: says to run it first", async () => {
    const api = shop();
    const written: Question = {
      ...savedQuestion(WRITTEN, "Refunds by hand", ordersQuery()),
      query: {
        type: "native",
        version: 1,
        datasourceId: DATASOURCE,
        language: "sql",
        text: "select 1",
        tags: [],
      },
      resultColumns: [],
    };
    api.questions.set(WRITTEN, written);
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    const option = await within(popover).findByRole("option", { name: /^Refunds by hand/ });
    expect(option.textContent).toContain("Run it first.");
    await user.click(option);
    expect(
      await within(popover).findByText(
        "“Refunds by hand” is written in SQL and has not been run since its SQL changed. Run it, then choose it here.",
      ),
    ).toBeDefined();
    expect(
      within(popover).getByRole("link", { name: "Open “Refunds by hand”" }).getAttribute("href"),
    ).toBe(`/question/${WRITTEN}`);
  });
});

describe("the saved questions offered as data", () => {
  useBoxes(1200, 800);

  /** The shop with `count` more saved questions on Customers, "Customers 001" on. */
  function withMany(count: number): FakeQuestionApi {
    const api = shop();
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: null, table: "customers" },
      stages: [{}],
    };
    for (let n = 1; n <= count; n++) {
      const id = `0193b000-0000-7000-8000-${String(n).padStart(12, "0")}`;
      const name = `Customers ${String(n).padStart(3, "0")}`;
      api.questions.set(id, savedQuestion(id, name, query));
    }
    return api;
  }

  it("are read a part at a time: the first, the next as the list's end comes into view, the rest by search", async () => {
    const api = withMany(120);
    const seen = observers();
    vi.stubGlobal("IntersectionObserver", seen.Observer);
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    await within(popover).findByRole("group", { name: "Saved questions" });
    // The group is drawn again as the list changes: found each time.
    const listed = () =>
      within(within(popover).getByRole("group", { name: "Saved questions" }))
        .getAllByRole("option")
        .map((option) => option.textContent);
    const asked = () =>
      api
        .callsTo("GET", /\/datasources\/[^/]+\/questions/)
        .map((call) => call.query?.get("cursor") ?? null);
    // Big customers and the first 49 of 120, by name: one part.
    await waitFor(() => expect(listed()).toHaveLength(50));
    expect(listed().at(-1)).toBe("Customers 049My items");
    expect(asked()).toEqual([null]);

    // The end of the list comes into view: the next part, then the last.
    seen.show(".ui-load-more");
    await waitFor(() => expect(listed()).toHaveLength(100));
    seen.show(".ui-load-more");
    await waitFor(() => expect(listed()).toHaveLength(121));
    expect(listed().at(-1)).toBe("Customers 120My items");
    expect(asked()).toEqual([
      null,
      expect.stringMatching(/@at-50$/),
      expect.stringMatching(/@at-100$/),
    ]);
    expect(within(popover).queryByRole("button", { name: "Show more" })).toBeNull();

    // A search asks the server, from its first part again.
    await user.type(within(popover).getByRole("combobox"), "Customers 11");
    await waitFor(() =>
      expect(
        api
          .callsTo("GET", /\/datasources\/[^/]+\/questions/)
          .at(-1)
          ?.query?.get("q"),
      ).toBe("Customers 11"),
    );
    await waitFor(() => expect(listed()).toHaveLength(10));
    expect(listed()[0]).toBe("Customers 110My items");
  });

  it("are read on past a part that holds none, and say so when the next part fails, with Retry", async () => {
    const api = withMany(60);
    api.savedEmptyFirst = true;
    const seen = observers();
    vi.stubGlobal("IntersectionObserver", seen.Observer);
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    await within(popover).findByRole("group", { name: "Saved questions" });
    const options = () =>
      within(within(popover).getByRole("group", { name: "Saved questions" })).getAllByRole(
        "option",
      );
    await waitFor(() => expect(options()).toHaveLength(50));
    expect(
      api
        .callsTo("GET", /\/datasources\/[^/]+\/questions/)
        .map((call) => call.query?.get("cursor") ?? null),
    ).toEqual([null, expect.stringMatching(/@at-0$/)]);

    const restore = api.wire.failWhile("GET", /\/datasources\/[^/]+\/questions/, () =>
      refuse(500, "internal", "Something went wrong."),
    );
    seen.show(".ui-load-more");
    expect(await within(popover).findByRole("alert")).toHaveProperty(
      "textContent",
      "The rest of the list could not be loaded.",
    );
    expect(options()).toHaveLength(50);
    restore();
    await user.click(within(popover).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(options()).toHaveLength(61));
  });
});

describe("a saved question as the data", () => {
  useBoxes(1200, 800);

  it("retries a failed input alone and follows its revision when its name changes", async () => {
    const api = shop();
    const restore = api.wire.failWhile("POST", /\/questions\/read$/, () =>
      refuse(503, "unavailable", "The input could not load."),
    );
    const { queryClient } = openQuestion(
      api,
      `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { questionId: BIG }))}`,
    );
    await screen.findByText("The input could not load.");
    const reads = api.callsTo("GET", /\/datasources$/).length;
    restore();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Data: Big customers" });
    expect(api.callsTo("GET", /\/datasources$/)).toHaveLength(reads);
    const input = api.questions.get(BIG);
    if (!input) throw new Error("Missing fixture");
    api.questions.set(BIG, { ...input, name: "Wholesale", revision: input.revision + 1 });
    await act(() =>
      queryClient.invalidateQueries({
        queryKey: apiKey(questionRoutes.get, { params: { id: BIG } }),
      }),
    );
    await screen.findByRole("button", { name: "Data: Wholesale" });
  });

  it("is chosen where a question starts, and the question reads from it", async () => {
    const api = shop();
    openQuestion(api, "/question/new");
    const saved = await screen.findByRole("group", { name: "Saved questions" });
    const user = userEvent.setup();
    await user.click(within(saved).getByRole("option", { name: "Big customers My items" }));
    await screen.findByRole("button", { name: "Data: Big customers" });
    await waitFor(() => expect(ran(api).source).toEqual({ type: "question", questionId: BIG }));
  });

  it("in SQL and not run since it changed: opens it, to be run first", async () => {
    const api = shop();
    api.questions.set(WRITTEN, {
      ...savedQuestion(WRITTEN, "Refunds by hand", ordersQuery()),
      query: {
        type: "native",
        version: 1,
        datasourceId: DATASOURCE,
        language: "sql",
        text: "select 1",
        tags: [],
      },
      resultColumns: [],
    });
    const { router } = openQuestion(api, "/question/new");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("option", { name: /^Refunds by hand/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/question/${WRITTEN}`));
  });

  it("replaces a table from the sentence, keeping the parts that still fit", async () => {
    const { api, user } = await onOrders();
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    const measure = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(measure).getByRole("option", { name: "Count of rows" }));
    await waitFor(() => expect(said(api)).toBe("Count from Orders"));

    await user.click(screen.getByRole("button", { name: "Data: Orders" }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(await within(data).findByRole("option", { name: "Big customers My items" }));
    await screen.findByRole("button", { name: "Data: Big customers" });
    await waitFor(() => expect(ran(api).source).toEqual({ type: "question", questionId: BIG }));
    expect(ran(api).stages[0]?.aggregations).toHaveLength(1);
  });
});

describe("a column of one's own", () => {
  useBoxes(1200, 800);

  it("is named and written with completion, then filtered on and summarized", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Column of your own");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    const formula = within(popover).getByRole("combobox", { name: "Formula" });
    await user.click(formula);
    await user.keyboard("[[Tot");
    const list = within(popover).getByRole("listbox", { name: "Columns and functions" });
    expect(within(list).getAllByRole("option")[0]?.textContent).toContain("Total");
    await user.keyboard("{Enter}");
    expect((formula as HTMLTextAreaElement).value).toBe("[Total]");
    await user.keyboard(" - 1");
    expect(await within(popover).findByText("Gives a number")).toBeDefined();
    await user.keyboard("{Enter}");
    await screen.findByRole("button", { name: "Column of your own: Net" });
    await waitFor(() => expect(said(api)).toBe("Orders, adding Net"));
    expect(ran(api).stages[0]?.custom).toEqual([
      { name: "net", displayName: "Net", expr: call("-", [col("total"), lit(1)]) },
    ]);

    // Filtered on, from the filter's columns.
    const filter = await add(user, "Filter");
    await user.click(within(filter).getByRole("option", { name: "Net" }));
    await user.type(within(filter).getByRole("textbox", { name: "From" }), "10");
    await user.type(within(filter).getByRole("textbox", { name: "To" }), "20");
    await user.click(within(filter).getByRole("button", { name: "Add filter" }));
    await waitFor(() =>
      expect(said(api)).toBe("Orders, adding Net, where Net is between 10 and 20"),
    );

    // Summarized, from the summary's columns.
    const summary = await add(user, "Summary");
    await user.click(within(summary).getByRole("option", { name: "Sum" }));
    await user.click(within(summary).getByRole("option", { name: "Net" }));
    await waitFor(() =>
      expect(said(api)).toBe("Sum of Net from Orders, adding Net, where Net is between 10 and 20"),
    );
  });

  it("says what is wrong where it is once typing stops, and adds nothing until it is right", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Column of your own");
    const formula = within(popover).getByRole("combobox", { name: "Formula" });
    await user.click(formula);
    await user.keyboard('[[Total] + "x"');
    const problems = await within(popover).findByRole("list", { name: "Problems" });
    // The query library's words, as it gives them: what is wrong, by what was written, and what
    // to write instead.
    expect(problems.textContent).toBe(
      'Error: “+” needs a number on each side, and "x" is text: write a number, such as 10, or a column of numbers.',
    );
    expect(formula.getAttribute("aria-invalid")).toBe("true");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    // Without a name, it asks for one.
    expect(within(popover).getByRole("alert").textContent).toBe("Name the column.");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    expect(screen.getByRole("dialog", { name: "Add" })).toBeDefined();
    expect(ran(api).stages[0]?.custom).toBeUndefined();
  });

  it("added with nothing written, says what to write, in the library's words", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Column of your own");
    await user.type(within(popover).getByRole("textbox", { name: "Name" }), "Net");
    await user.click(within(popover).getByRole("button", { name: "Add column" }));
    expect(within(popover).getByRole("alert").textContent).toBe(
      "Write a formula: columns in brackets, numbers, text in quotation marks, and functions by name.",
    );
    expect(ran(api).stages[0]?.custom).toBeUndefined();
  });

  it("from the keyboard: Escape puts the completions away, then drops the edit unsaved", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Column of your own");
    await user.keyboard("Net");
    await user.tab();
    await user.keyboard("[[Tot");
    const list = within(popover).getByRole("listbox", {
      hidden: true,
      name: "Columns and functions",
    });
    expect(list.hidden).toBe(false);
    await user.keyboard("{Escape}");
    expect(list.hidden).toBe(true);
    expect(screen.getByRole("dialog", { name: "Add" })).toBeDefined();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add" })).toBeNull());
    expect(ran(api).stages[0]?.custom).toBeUndefined();
  });
});

describe("a summary by formula", () => {
  useBoxes(1200, 800);

  it("adds Sum of Total ÷ Count, and opens again as its formula", async () => {
    const { api, user } = await onOrders();
    await user.click(screen.getByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    await user.keyboard("sum([[Total]) / count()");
    await user.click(within(popover).getByRole("button", { name: "Add summary" }));
    await screen.findByRole("button", { name: "Measure: Sum of Total ÷ Count" });
    await waitFor(() => expect(said(api)).toBe("Sum of Total ÷ Count from Orders"));

    await user.click(screen.getByRole("button", { name: "Measure: Sum of Total ÷ Count" }));
    const again = await screen.findByRole("dialog", { name: "Measure" });
    expect(
      (within(again).getByRole("combobox", { name: "Formula" }) as HTMLTextAreaElement).value,
    ).toBe("sum([Total]) / count()");
  });
});

describe("the columns to show", () => {
  useBoxes(1200, 800);

  it("are chosen and ordered, and All columns adds nothing", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Which columns to show");
    await user.click(within(popover).getByRole("checkbox", { name: "Gift" }));
    // Status is the table's first column; ID goes before it.
    await user.click(within(popover).getByRole("button", { name: "Move ID up" }));
    await user.click(within(popover).getByRole("button", { name: "Show these columns" }));
    await waitFor(() => expect(said(api)).toBe("Orders showing 5 columns"));
    expect(ran(api).stages[0]?.fields).toEqual([
      col("id"),
      col("status"),
      col("customer_id"),
      col("created_at"),
      col("total"),
    ]);

    await user.click(screen.getByRole("button", { name: "Columns: 5 columns" }));
    const again = await screen.findByRole("dialog", { name: "Columns" });
    await user.click(within(again).getByRole("button", { name: "All columns" }));
    await waitFor(() => expect(said(api)).toBe("Orders"));
    expect(ran(api).stages[0]?.fields).toBeUndefined();
  });
});

describe("a filter on the result", () => {
  useBoxes(1200, 800);

  it("reads on from the summary, and goes with its step when removed", async () => {
    const api = shop();
    api.questions.set(
      COUNTED,
      savedQuestion(COUNTED, "Orders by status", {
        ...ordersQuery(),
        stages: [
          {
            aggregations: [{ name: "count", expr: call("count", []) }],
            breakouts: [{ name: "status", expr: col("status") }],
          },
        ],
      }),
    );
    openQuestion(api, `/question/${COUNTED}`);
    const user = userEvent.setup();
    const popover = await add(user, "Filter on the result");
    await user.click(within(popover).getByRole("option", { name: "Count" }));
    await user.type(within(popover).getByRole("textbox", { name: "From" }), "5");
    await user.type(within(popover).getByRole("textbox", { name: "To" }), "50");
    await user.click(within(popover).getByRole("button", { name: "Add filter" }));
    await waitFor(() =>
      expect(said(api)).toBe(
        "Count from Orders by Status, keeping rows where Count is between 5 and 50",
      ),
    );
    expect(ran(api).stages).toHaveLength(2);

    const phrase = screen.getByRole("button", { name: "Filter: Count is between 5 and 50" });
    phrase.focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(said(api)).toBe("Count from Orders by Status"));
    expect(ran(api).stages).toHaveLength(1);
  });
});

describe("at a phone's width", () => {
  type Happy = typeof window & {
    happyDOM?: { setViewport(viewport: { width: number; height: number }): void };
  };
  useBoxes(390, 844);

  it("folds the prompts into Add, which offers them all", async () => {
    (window as Happy).happyDOM?.setViewport({ width: 390, height: 844 });
    try {
      const { api, user } = await onOrders();
      expect(screen.queryByRole("button", { name: "Add a measure" })).toBeNull();
      // Add follows the sentence's last word, in the sentence itself.
      const sentence = screen.getByRole("button", { name: /^Data: / }).closest("p");
      expect(sentence?.lastElementChild?.textContent?.trim()).toBe("add");
      const popover = await add(user, "Summary");
      await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
      await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});

describe("matching stored columns", () => {
  useBoxes(1200, 800);
  it("does not offer a floating point match for an integer", async () => {
    const api = shop();
    api.tables = api.tables.map((t) =>
      t.name !== "reviews"
        ? t
        : {
            ...t,
            fields: t.fields.map((f) =>
              f.name === "rating"
                ? { ...f, baseType: "float", databaseType: "double precision" }
                : f,
            ),
          },
    );
    const { user } = await onOrders(api);
    const popover = await add(user, "Data from another table");
    await user.click(within(popover).getByRole("option", { name: "Reviews" }));
    await user.click(await within(popover).findByRole("combobox", { name: "Column of Orders" }));
    await user.click(
      within(await screen.findByRole("listbox", { name: "Column of Orders" })).getByRole("option", {
        name: /^Customer ID/,
      }),
    );
    await user.click(within(popover).getByRole("combobox", { name: "Column of Reviews" }));
    const right = within(await screen.findByRole("listbox", { name: "Column of Reviews" }));
    expect(right.queryByRole("option", { name: /Rating/ })).toBeNull();
    expect(right.getByRole("option", { name: /Customer ID/ })).toBeTruthy();
  });
});
