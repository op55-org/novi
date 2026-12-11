import type { Field, Question, StructuredQuery, TableMetadata } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { outputColumns, resolve, sentence } from "@novi/query";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { questionMetadata } from "../../src/features/questions/metadata.ts";
import { sentenceText } from "../../src/features/questions/naming.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { observers } from "../observers.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { customers, DATASOURCE, datasource, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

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

/** A field like `base`, as another column with an id of its own. */
const fieldLike = (base: Field | undefined, id: string, changes: Partial<Field>): Field => {
  if (!base) throw new Error("No field to copy.");
  return { ...base, id, foreignKey: null, semanticType: null, primaryKey: false, ...changes };
};

/** Reviews of the shop: by customer, with no key to Orders, several to a customer. */
const reviews: TableMetadata = {
  ...customers,
  id: "0193a000-0000-7000-9000-0000000000f0",
  name: "reviews",
  displayName: "Reviews",
  fields: [
    fieldLike(customers.fields[0], "0193a000-0000-7000-8000-0000000000f1", {
      primaryKey: true,
      semanticType: "key",
    }),
    fieldLike(orders.fields[1], "0193a000-0000-7000-8000-0000000000f2", {}),
    fieldLike(orders.fields[0], "0193a000-0000-7000-8000-0000000000f3", {
      name: "rating",
      displayName: "Rating",
    }),
  ],
};

const ORDERS = `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: "orders" }))}`;
const BIG = "0193b000-0000-7000-8000-00000000d001";
const WRITTEN = "0193b000-0000-7000-8000-00000000d002";
const COUNTED = "0193b000-0000-7000-8000-00000000d003";

function shop(): FakeQuestionApi {
  const api = new FakeQuestionApi();
  api.tables = [orders, customers, reviews];
  api.datasource = { ...datasource, joinStrategies: ["inner", "left", "right", "full"] };
  const big: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: null, table: "customers" },
    stages: [{}],
  };
  // Stored with the columns it returns, as the server stores them.
  const resultColumns = outputColumns(
    resolve(big, questionMetadata(api.datasource, api.tables, {}).provider),
  );
  api.questions.set(BIG, { ...savedQuestion(BIG, "Big customers", big), resultColumns });
  return api;
}

/** The query the page ran last: one it composed, or a saved question as saved. */
function ran(api: FakeQuestionApi): StructuredQuery {
  const run = api.runs.at(-1);
  const query = run?.query ?? (run?.questionId ? api.questions.get(run.questionId)?.query : null);
  if (query?.type !== "structured") throw new Error("Nothing was run.");
  return query;
}

/** The last query run, as its sentence reads. */
const said = (api: FakeQuestionApi) =>
  sentenceText(sentence(ran(api), questionMetadata(api.datasource, api.tables, {}).provider));

/** Opens Add and chooses `kind` in it; the popover it opened. */
async function add(user: ReturnType<typeof userEvent.setup>, kind: string) {
  await user.click(await screen.findByRole("button", { name: "Add to the question" }));
  const popover = await screen.findByRole("dialog", { name: "Add" });
  await user.click(within(popover).getByRole("option", { name: kind }));
  return popover;
}

/** Opens the page on Orders, its first rows run. */
async function onOrders(api: FakeQuestionApi = shop()) {
  openQuestion(api, ORDERS);
  await screen.findByRole("button", { name: "Data: Orders" });
  await waitFor(() => expect(api.runs.length).toBeGreaterThan(0));
  return { api, user: userEvent.setup() };
}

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
    expect(within(popover).getByRole("button", { name: "Column of Orders" }).textContent).toBe(
      "Customer ID",
    );
    expect(within(popover).getByRole("button", { name: "Column of Customers" }).textContent).toBe(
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

    await user.click(within(popover).getByRole("button", { name: "Column of Orders" }));
    const left = await screen.findByRole("listbox", { name: "Column of Orders" });
    // Only what pairs with a column of Reviews, all of them numbers: not Status, which is text.
    expect(within(left).queryByRole("option", { name: /^Status/ })).toBeNull();
    await user.click(within(left).getByRole("option", { name: /^Customer ID/ }));
    await user.click(within(popover).getByRole("button", { name: "Column of Reviews" }));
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

  it("from a saved question, offered beside the tables, through the key to the table it reads", async () => {
    const { api, user } = await onOrders();
    const popover = await add(user, "Data from another table");
    const saved = await within(popover).findByRole("group", { name: "Saved questions" });
    await user.click(within(saved).getByRole("option", { name: "Big customers" }));
    // Its ID is Customers' ID, which Orders' Customer ID refers to: added at once.
    await screen.findByRole("button", { name: "Data from another table: Big customers" });
    expect(
      within(popover).getByRole("button", { name: "Column of Big customers" }).textContent,
    ).toBe("ID");
    await waitFor(() =>
      expect(ran(api).stages[0]?.joins?.[0]?.source).toEqual({ type: "question", questionId: BIG }),
    );
    expect(said(api)).toBe("Orders with Big customers");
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
    expect(listed().at(-1)).toBe("Customers 049");
    expect(asked()).toEqual([null]);

    // The end of the list comes into view: the next part, then the last.
    seen.show(".ui-load-more");
    await waitFor(() => expect(listed()).toHaveLength(100));
    seen.show(".ui-load-more");
    await waitFor(() => expect(listed()).toHaveLength(121));
    expect(listed().at(-1)).toBe("Customers 120");
    expect(asked()).toEqual([null, "at-50", "at-100"]);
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
    expect(listed()[0]).toBe("Customers 110");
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
    ).toEqual([null, "at-0"]);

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

  it("is chosen where a question starts, and the question reads from it", async () => {
    const api = shop();
    openQuestion(api, "/question/new");
    const saved = await screen.findByRole("group", { name: "Saved questions" });
    const user = userEvent.setup();
    await user.click(within(saved).getByRole("option", { name: "Big customers" }));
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
    await user.click(await within(data).findByRole("option", { name: "Big customers" }));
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
      const popover = await add(user, "Summary");
      await user.click(within(popover).getByRole("option", { name: "Count of rows" }));
      await waitFor(() => expect(said(api)).toBe("Count from Orders"));
    } finally {
      (window as Happy).happyDOM?.setViewport({ width: 1024, height: 768 });
    }
  });
});
