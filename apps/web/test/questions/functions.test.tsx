import { call, col, type StructuredQuery } from "@novi/core";
import { builtinFunctions, listingAt } from "@novi/query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../src/api/index.ts";
import { withMetadata } from "../../src/features/dashboards/questions.ts";
import { draftOf } from "../../src/features/questions/draft.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { customers, datasource, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion, withDraft } from "./harness.tsx";

/**
 * The data source's description says which functions its engine runs:
 * the builder offers only those, and a question that uses another says
 * which one this data source cannot run.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A source whose engine has no median and no approximate distinct count. */
function shop() {
  const api = new FakeQuestionApi();
  api.datasource = {
    ...datasource,
    functions: builtinFunctions()
      .list()
      .map((def) => def.name)
      .filter((name) => name !== "median" && name !== "approx-distinct"),
  };
  api.answer = () => resultOf([column("count", "Count", "aggregation", "integer")], [[3]]);
  return api;
}

/** What the list under a formula's field offers; nothing when it is not shown. */
function offered(): string[] {
  const list = screen.queryByRole("listbox", { name: "Columns and functions" });
  return list
    ? within(list)
        .queryAllByRole("option")
        .map((option) => option.textContent ?? "")
    : [];
}

describe("functions the data source's engine cannot run", () => {
  useBoxes(1200, 800);

  it("are not offered among the summaries", async () => {
    openQuestion(shop(), withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog");
    expect(within(popover).getByRole("option", { name: /^Average/ })).toBeDefined();
    expect(within(popover).queryByRole("option", { name: /Median/ })).toBeNull();
    expect(within(popover).queryByRole("option", { name: /^Approximate/ })).toBeNull();
  });

  it("are not offered while a formula is written, and are refused in the query library's words", async () => {
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    await user.keyboard("me");
    expect(offered().some((label) => label.startsWith("median"))).toBe(false);
    await user.keyboard("{Backspace}{Backspace}av");
    expect(offered().some((label) => label.startsWith("avg"))).toBe(true);
    await user.keyboard("{Backspace}{Backspace}approx");
    expect(offered().some((label) => label.startsWith("approxDistinct"))).toBe(false);

    // Typed in full, it is refused once, in the words the query library gives.
    await user.keyboard("{Backspace>6}median([[Total])");
    const problems = await within(popover).findByRole("list", { name: "Problems" });
    expect(problems.textContent).toBe(
      "Error: This data source's database cannot work out median(…): write the formula without it.",
    );
    const runs = api.runs.length;
    await user.click(within(popover).getByRole("button", { name: "Add summary" }));
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(api.runs).toHaveLength(runs);
    expect(screen.getByRole("dialog", { name: "Measure" })).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Measure: Median/ })).toBeNull();
  });

  it("are offered for the columns whose type the engine computes them of", async () => {
    const api = shop();
    api.datasource = {
      ...api.datasource,
      functions: builtinFunctions()
        .list()
        .map((def) => def.name),
      functionsWithheld: { median: ["decimal"] },
    };
    openQuestion(api, withDraft("/question/new", draftOf(ordersQuery())));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const popover = await screen.findByRole("dialog");
    await user.click(within(popover).getByRole("option", { name: /Median/ }));
    expect(await within(popover).findByRole("option", { name: /^Customer ID/ })).toBeDefined();
    expect(within(popover).queryByRole("option", { name: /^Total/ })).toBeNull();
    await user.click(within(popover).getByRole("button", { name: "Back" }));
    await user.click(await within(popover).findByRole("option", { name: /^Average/ }));
    expect(await within(popover).findByRole("option", { name: /^Total/ })).toBeDefined();
  });

  it("are named in a question that uses one, once, where its answer would be", async () => {
    const median: StructuredQuery = {
      ...ordersQuery(),
      stages: [{ aggregations: [{ name: "median", expr: call("median", [col("total")]) }] }],
    };
    const api = shop();
    openQuestion(api, withDraft("/question/new", draftOf(median)));
    const answer = await screen.findByRole("region", { name: "Answer" });
    const line = await within(answer).findByText("This data source cannot compute Median.");
    // One line: no heading, no instruction, said once.
    expect(within(answer).queryByRole("heading")).toBeNull();
    expect(within(answer).getAllByText(/cannot compute Median/)).toHaveLength(1);
    expect(answer.textContent).not.toMatch(/cannot run yet|Fix or remove/);
    // The part stays marked in the sentence, and the line is its description.
    const part = screen.getByRole("button", { name: /^Measure: Median of Total, has a problem/ });
    expect(part.getAttribute("aria-describedby")?.split(" ")).toContain(line.id);
    // The page says so itself: it asks the server for no run (which would refuse it with the same words).
    await act(() => new Promise((done) => setTimeout(done, 300)));
    expect(api.runs).toEqual([]);
  });
});

/** Another data source, whose Customers ("Buyers") the shop's Orders are joined with. */
const WAREHOUSE = "0193a000-0000-7000-8000-0000000000aa";
/** Saved questions: one that joins the Warehouse, and one built on it. */
const JOINING = "0193a000-0000-7000-8000-0000000000a1";
const ON_IT = "0193a000-0000-7000-8000-0000000000a2";

const counted = [{ name: "count", expr: call("count", []) }];

/** The shop's Orders joined with the Warehouse's customers, counted. */
const joined: StructuredQuery = {
  ...ordersQuery(),
  stages: [
    {
      joins: [
        {
          alias: "buyers",
          strategy: "left",
          source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "customers" },
          on: call("=", [col("customer_id"), col("id", { join: "buyers" })]),
        },
      ],
      aggregations: counted,
    },
  ],
};

/** The rows of a saved question, counted. */
const countOf = (questionId: string): StructuredQuery => ({
  ...ordersQuery(),
  source: { type: "question", questionId },
  stages: [{ aggregations: counted }],
});

/** The shop's Orders joined with a saved question of its own data source, counted. */
const joinedWith = (questionId: string): StructuredQuery => ({
  ...ordersQuery(),
  stages: [
    {
      joins: [
        {
          alias: "saved",
          strategy: "left",
          source: { type: "question", questionId },
          on: call("=", [col("customer_id"), col("count", { join: "saved" })]),
        },
      ],
      aggregations: counted,
    },
  ],
});

/**
 * The shop beside the Warehouse, with a chain of saved questions over the
 * two: where they are combined every function but powers runs.
 */
function shopAndWarehouse() {
  const api = shop();
  api.datasource = {
    ...api.datasource,
    combines: builtinFunctions()
      .list()
      .map((def) => def.name)
      .filter((name) => name !== "power"),
  };
  api.others = [
    {
      source: { ...datasource, id: WAREHOUSE, name: "Warehouse" },
      tables: [
        {
          ...customers,
          id: "0193a000-0000-7000-9000-0000000000e0",
          datasourceId: WAREHOUSE,
          displayName: "Buyers",
        },
      ],
    },
  ];
  const resultColumns = [column("count", "Count", "aggregation", "integer")];
  for (const saved of [
    savedQuestion(JOINING, "Orders with buyers", joined),
    savedQuestion(ON_IT, "How many of them", countOf(JOINING)),
  ]) {
    api.questions.set(saved.id, { ...saved, resultColumns });
  }
  return api;
}

describe("functions of a question that combines data sources", () => {
  useBoxes(1200, 800);

  it.each([
    ["joins one itself", joined],
    ["is built on a saved question that does", countOf(JOINING)],
    ["is built on one built on that", countOf(ON_IT)],
    ["joins one built on that", joinedWith(ON_IT)],
  ])("are those of the engine that combines them, where it %s", async (_how, query) => {
    openQuestion(shopAndWarehouse(), withDraft("/question/new", draftOf(query)));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add another measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    // The source has no median; where the rows are combined there is one.
    expect(within(popover).getByRole("option", { name: /Median/ })).toBeDefined();
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    await user.keyboard("me");
    expect(offered().some((label) => label.startsWith("median"))).toBe(true);
    await user.keyboard("{Backspace}{Backspace}pow");
    expect(offered().some((label) => label.startsWith("power"))).toBe(false);
    await user.keyboard("er(count(), 2)");
    const problems = await within(popover).findByRole("list", { name: "Problems" });
    expect(problems.textContent).toBe(
      "Error: power(…) cannot be worked out where data sources are combined: write the formula without it.",
    );
  });

  it("are so once a saved question over them is chosen as the data, and the server runs one", async () => {
    const api = shopAndWarehouse();
    const accepted: (StructuredQuery | null)[] = [];
    const answer = api.answer;
    api.answer = (run) => {
      accepted.push(run.query);
      return answer(run);
    };
    const start: StructuredQuery = { ...ordersQuery(), stages: [{ aggregations: counted }] };
    openQuestion(api, withDraft("/question/new", draftOf(start)));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Data: Orders" }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(
      await within(data).findByRole("option", { name: "How many of them My items" }),
    );
    await screen.findByRole("button", { name: "Data: How many of them" });

    await user.click(screen.getByRole("button", { name: "Add another measure" }));
    const popover = await screen.findByRole("dialog", { name: "Measure" });
    expect(within(popover).getByRole("option", { name: /Median/ })).toBeDefined();
    await user.click(within(popover).getByRole("option", { name: "Formula" }));
    await user.keyboard("median([[Count])");
    await user.click(within(popover).getByRole("button", { name: "Add summary" }));
    await screen.findByRole("button", { name: /^Measure: Median of Count/ });
    await waitFor(() =>
      expect(accepted.at(-1)?.stages[0]?.aggregations?.map((each) => each.expr)).toEqual([
        call("count", []),
        call("median", [col("count")]),
      ]),
    );
  });

  it("are so for a card of a dashboard, through every question it is built on", async () => {
    const api = shopAndWarehouse();
    vi.stubGlobal("fetch", api.fetch);
    const query = countOf(ON_IT);
    const card = savedQuestion("0193a000-0000-7000-8000-0000000000a3", "Counted again", query);
    const read = await withMetadata(createQueryClient(), card, api.functions);
    expect(read.failed).toBeUndefined();
    if (!read.metadata) throw new Error("The card's metadata was not read.");
    const { provider, calls } = read.metadata;
    const { supports } = listingAt(query, 0, { metadata: provider, ...calls });
    expect(supports?.has("median")).toBe(true);
    expect(supports?.has("power")).toBe(false);
  });
});
