import type { StructuredQuery, TableMetadata } from "@novi/core";
import { call, col, DEFAULT_INSTANCE_SETTINGS } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { customers, DATASOURCE, orders, ordersQuery } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion, savedQuestion } from "./harness.tsx";

/**
 * A large table that has a main time opens on a recent period: a filter
 * like any other, in the sentence, in the statement, and gone when it is
 * removed. The page asks the query library what a question opens as and
 * runs nothing before it knows; what the person made or saved is never
 * given a period. An answer the period left empty says which period, and
 * offers every date.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = "0193b000-0000-7000-8000-00000000be01";
const address = (table: string) =>
  `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: table }))}`;

/** Orders past the size that counts as large, kept by when each was created. */
const large: TableMetadata = { ...orders, rowEstimate: 50_000_000, mainTime: "created_at" };

/** The filter a large Orders opens with, as the settings have it unless they are changed. */
const recent = (period: { amount: number; unit: string } = { amount: 30, unit: "day" }) =>
  call("time-relative", [col("created_at")], {
    direction: "last",
    ...period,
    includeCurrent: true,
  });

const PHRASE = "Filter: Created at is in the previous 30 days and today";

function shop(...tables: TableMetadata[]) {
  const api = new FakeQuestionApi();
  api.tables = tables.length ? tables : [large, customers];
  api.answer = () => resultOf([column("id", "ID", "breakout", "integer")], [[1], [2]]);
  return api;
}

/** What each run asked, by its first stage. */
const asked = (api: FakeQuestionApi) => api.runs.map((run) => run.query?.stages[0]);

/** The table a run read. */
const sourceOf = (query: StructuredQuery | null | undefined) =>
  query?.source.type === "table" ? query.source.table : undefined;

describe("a new question on a large table", () => {
  useBoxes(1200, 800);

  it("opens on a recent period, which the sentence says and removing takes away", async () => {
    const api = shop();
    const { router } = openQuestion(api, address("orders"));
    const user = userEvent.setup();
    const phrase = await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(api.runs).toHaveLength(1));
    // Its first run already asks for the period: the table was never read whole.
    expect(asked(api)).toEqual([{ filters: [recent()] }]);
    const q = () => (router.state.location.search as { q?: string }).q ?? "";
    expect(q()).toMatch(/^start\./);

    phrase.focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(api.runs).toHaveLength(2));
    expect(asked(api)[1]).toEqual({});
    expect(screen.queryByRole("button", { name: PHRASE })).toBeNull();

    // Back is the question as it opened; forward is without its period.
    router.history.back();
    await screen.findByRole("button", { name: PHRASE });
    expect(q()).toMatch(/^start\./);
    router.history.forward();
    await waitFor(() => expect(screen.queryByRole("button", { name: PHRASE })).toBeNull());
  });

  it("opens the same from the list of data", async () => {
    const api = shop();
    openQuestion(api, "/question/new");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("option", { name: "Orders" }));
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
  });

  it.each<[string, TableMetadata]>([
    ["is not large", { ...large, rowEstimate: 9_999_999 }],
    ["has no estimate", { ...large, rowEstimate: null }],
    ["has no main time", { ...large, mainTime: null }],
    [
      "the person sees some rows of, and is not told how large it is",
      { ...large, access: { level: "query", rowsLimited: true } },
    ],
  ])("opens whole a table that %s", async (_what, table) => {
    const api = shop(table, customers);
    openQuestion(api, address("orders"));
    await screen.findByRole("button", { name: "Data: Orders" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
  });

  it("follows the instance's settings: from how many rows, and the period", async () => {
    const api = shop({ ...large, rowEstimate: 1000 }, customers);
    api.settings = {
      ...DEFAULT_INSTANCE_SETTINGS,
      largeTableRows: 1000,
      largeTablePeriod: { amount: 3, unit: "month" },
    };
    const first = openQuestion(api, address("orders"));
    await screen.findByRole("button", {
      name: "Filter: Created at is in the previous 3 months and this month",
    });
    await waitFor(() =>
      expect(asked(api)).toEqual([{ filters: [recent({ amount: 3, unit: "month" })] }]),
    );
    first.unmount();

    const none = shop();
    none.settings = { ...DEFAULT_INSTANCE_SETTINGS, largeTableRows: null };
    openQuestion(none, address("orders"));
    await waitFor(() => expect(asked(none)).toEqual([{}]));
  });

  it("runs nothing until it knows how the table opens", async () => {
    const api = shop();
    const held = api.wire.hold("GET", /\/settings$/);
    openQuestion(api, address("orders"));
    await screen.findByText("Opening the table");
    await waitFor(() => expect(held.count()).toBeGreaterThan(0));
    expect(api.runs).toHaveLength(0);
    held.end();
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
  });

  it("says when it cannot know, and opens once it can, never the whole table instead", async () => {
    const api = shop();
    const restore = api.wire.failWhile("GET", /\/settings$/, () =>
      refuse(503, "unavailable", "The settings could not be read."),
    );
    openQuestion(api, address("orders"));
    await screen.findByRole("heading", { name: "Novi could not open this table" });
    expect(screen.getByText("The settings could not be read.")).toBeDefined();
    expect(api.runs).toHaveLength(0);
    restore();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
  });

  it("keeps the question it opened when a sync changes the table meanwhile", async () => {
    const api = shop();
    const { router, queryClient } = openQuestion(api, address("orders"));
    const user = userEvent.setup();
    const phrase = await screen.findByRole("button", { name: PHRASE });
    api.tables = [{ ...large, rowEstimate: 10 }, customers];
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findByRole("button", { name: PHRASE })).toBeDefined();
    phrase.focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(screen.queryByRole("button", { name: PHRASE })).toBeNull());
    router.history.back();
    expect(await screen.findByRole("button", { name: PHRASE })).toBeDefined();
  });
});

describe("choosing a large table for a question already open", () => {
  useBoxes(1200, 800);

  const chooseOrders = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Data: Customers" }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(await within(data).findByRole("option", { name: "Orders" }));
    await screen.findByRole("button", { name: "Data: Orders" });
  };

  it("opens it on its period when the question held nothing but its data", async () => {
    const api = shop();
    openQuestion(api, address("customers"));
    await screen.findByRole("button", { name: "Data: Customers" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));
    await chooseOrders(userEvent.setup());
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api).at(-1)).toEqual({ filters: [recent()] }));
    // It was never asked for whole on the way.
    expect(api.runs.filter((run) => sourceOf(run.query) === "orders")).toHaveLength(1);
  });

  it("adds nothing to what the person made", async () => {
    const api = shop();
    openQuestion(api, address("customers"));
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a measure" }));
    const measure = await screen.findByRole("dialog", { name: "Measure" });
    await user.click(within(measure).getByRole("option", { name: "Count of rows" }));
    await screen.findByRole("button", { name: /^Measure: Count/ });
    await chooseOrders(user);
    await waitFor(() => expect(sourceOf(api.runs.at(-1)?.query)).toBe("orders"));
    expect(asked(api).at(-1)?.filters).toBeUndefined();
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
  });
});

describe("what is not a new question on a table", () => {
  useBoxes(1200, 800);

  it("is not given a period: a saved question on a large one runs as saved", async () => {
    const api = shop();
    api.questions.set(ID, savedQuestion(ID, "Every order", ordersQuery()));
    openQuestion(api, `/question/${ID}`);
    await screen.findByRole("button", { name: "Data: Orders" });
    await waitFor(() => expect(api.runs).toHaveLength(1));
    expect(api.runs[0]?.questionId).toBe(ID);
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("an answer its period left empty", () => {
  useBoxes(1200, 800);

  /** Orders whose rows are all older than the period. */
  function old() {
    const api = shop();
    api.answer = (run) =>
      resultOf(
        [column("id", "ID", "breakout", "integer")],
        run.query?.stages[0]?.filters ? [] : [[1], [2]],
      );
    return api;
  }

  it("says which period, and shows every date when asked to", async () => {
    const api = old();
    openQuestion(api, address("orders"));
    await screen.findByRole("heading", {
      name: "No rows from the previous 30 days and today",
    });
    expect(screen.queryByText(/These filters leave every row out/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Show all dates" }));
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }, {}]));
    await waitFor(() => expect(screen.queryByRole("heading", { name: /^No rows/ })).toBeNull());
    expect(screen.queryByRole("button", { name: PHRASE })).toBeNull();
  });

  it("names every filter when the period is not the only one", async () => {
    const api = old();
    const query: StructuredQuery = {
      ...ordersQuery(),
      stages: [{ filters: [recent(), call("is-empty", [col("status")])] }],
    };
    api.questions.set(ID, savedQuestion(ID, "Unsaid orders", query));
    api.answer = () => resultOf([column("id", "ID", "breakout", "integer")], []);
    openQuestion(api, `/question/${ID}`);
    await screen.findByRole("heading", { name: "No rows match" });
    expect(screen.getByText(/These filters leave every row out/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Show all dates" })).toBeNull();
  });

  it("offers no change to someone who may only see the question", async () => {
    const api = old();
    api.tables = [{ ...large, access: { level: "view", rowsLimited: false } }, customers];
    const query: StructuredQuery = { ...ordersQuery(), stages: [{ filters: [recent()] }] };
    api.questions.set(ID, {
      ...savedQuestion(ID, "Recent orders", query),
      actions: { rename: false, edit: false, move: false, trash: false, restore: false },
      canEditQuery: false,
    });
    api.answer = () => resultOf([column("id", "ID", "breakout", "integer")], []);
    openQuestion(api, `/question/${ID}`);
    await screen.findByRole("heading", {
      name: "No rows from the previous 30 days and today",
    });
    expect(screen.queryByRole("button", { name: "Show all dates" })).toBeNull();
  });
});
