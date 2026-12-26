import type { StructuredQuery, TableMetadata } from "@novi/core";
import {
  call,
  col,
  DEFAULT_INSTANCE_SETTINGS,
  settingsForEveryone,
  settingsRoutes,
} from "@novi/core";
import type { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiQuery, tableKey, tableQuery } from "../../src/api/index.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { column, resultOf } from "../dashboards/harness.tsx";
import { LIMITS } from "../files.ts";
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
  // The tables used last, which the list of data would read before a test does.
  localStorage.clear();
});

const ID = "0193b000-0000-7000-8000-00000000be01";
const address = (table: string) =>
  `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: table }))}`;

/** Orders, which the server says is large, kept by when each was created. */
const large: TableMetadata = {
  ...orders,
  rowEstimate: 50_000_000,
  large: true,
  mainTime: "created_at",
};

/** The filter a large Orders opens with, as the settings have it unless they are changed. */
const recent = (period: { amount: number; unit: string } = { amount: 30, unit: "day" }) =>
  call("time-relative", [col("created_at")], {
    direction: "last",
    ...period,
    includeCurrent: true,
  });

const PHRASE = "Filter: Created at is in the previous 30 days and today";
const ORDERS_AT = { datasourceId: DATASOURCE, schema: null, table: "orders" };
/** Where the page holds Orders. */
const ORDERS = tableKey(ORDERS_AT);

function shop(...tables: TableMetadata[]) {
  const api = new FakeQuestionApi();
  api.tables = tables.length ? tables : [large, customers];
  api.answer = () => resultOf([column("id", "ID", "breakout", "integer")], [[1], [2]]);
  return api;
}

/** What each run asked, by its first stage. */
const asked = (api: FakeQuestionApi) => api.runs.map((run) => run.query?.stages[0]);

/** The reads an opening makes, each as another part of the page may have asked for it before. */
const READS = [
  {
    what: "the table",
    method: "POST",
    path: /\/tables\/fields$/,
    ask: (client: QueryClient): Promise<unknown> =>
      client.fetchQuery({ ...tableQuery(client, ORDERS_AT), staleTime: 0 }),
  },
  {
    what: "the settings",
    method: "GET",
    path: /\/settings$/,
    ask: (client: QueryClient): Promise<unknown> =>
      client.fetchQuery({ ...apiQuery(settingsRoutes.get), staleTime: 0 }),
  },
];

/** The shop as it was: Orders small, and large tables opening on nine months. */
function before() {
  const api = shop(orders, customers);
  api.settings = { ...DEFAULT_INSTANCE_SETTINGS, largeTablePeriod: { amount: 9, unit: "month" } };
  return api;
}

/** Has the page read Orders or the settings as they were, the answer still on its way, and then changes both. */
async function askedBefore(
  api: FakeQuestionApi,
  client: QueryClient,
  { method, path, ask }: (typeof READS)[number],
) {
  const held = api.wire.hold(method, path);
  void ask(client).catch(() => undefined);
  await waitFor(() => expect(held.count()).toBe(1));
  api.tables = [large, customers];
  api.settings = { ...DEFAULT_INSTANCE_SETTINGS };
  return held;
}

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

  it("opens the same for someone who sees only some of its rows, and is not told how many", async () => {
    const api = shop({ ...large, access: { level: "query", rowsLimited: true } }, customers);
    openQuestion(api, address("orders"));
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
  });

  it.each<[string, TableMetadata]>([
    ["the server does not say is large, whatever its estimate", { ...large, large: false }],
    ["has no main time", { ...large, mainTime: null }],
  ])("opens whole a table that %s", async (_what, table) => {
    const api = shop(table, customers);
    openQuestion(api, address("orders"));
    await screen.findByRole("button", { name: "Data: Orders" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
  });

  it("opens on the period the instance's settings say", async () => {
    const api = shop();
    api.settings = {
      ...DEFAULT_INSTANCE_SETTINGS,
      largeTablePeriod: { amount: 3, unit: "month" },
    };
    openQuestion(api, address("orders"));
    await screen.findByRole("button", {
      name: "Filter: Created at is in the previous 3 months and this month",
    });
    await waitFor(() =>
      expect(asked(api)).toEqual([{ filters: [recent({ amount: 3, unit: "month" })] }]),
    );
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

  it.each([
    ["long ago", 1],
    ["just now", undefined],
  ])(
    "opens a table read %s by how it is now, not as the page holds it",
    async (_when, updatedAt) => {
      const api = shop();
      const { router, queryClient } = openQuestion(api, "/question/new");
      await screen.findByRole("option", { name: "Orders" });
      // Small when the page read it, and large since.
      queryClient.setQueryData(ORDERS, orders, updatedAt === undefined ? {} : { updatedAt });
      const held = api.wire.hold("POST", /\/tables\/fields$/);
      await act(async () => router.history.push(address("orders")));
      await waitFor(() => expect(held.count()).toBeGreaterThan(0));
      await screen.findByText("Opening the table");
      expect(api.runs).toHaveLength(0);
      held.end();
      await screen.findByRole("button", { name: PHRASE });
      await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
    },
  );

  it.each([
    ["the settings", "GET", /\/settings$/],
    ["the table", "POST", /\/tables\/fields$/],
  ] as const)(
    "does not open by what it holds of %s when they cannot be read now",
    async (_what, method, path) => {
      const api = shop();
      const { router, queryClient } = openQuestion(api, "/question/new");
      await screen.findByRole("option", { name: "Orders" });
      queryClient.setQueryData(ORDERS, large);
      queryClient.setQueryData(apiQuery(settingsRoutes.get).queryKey, {
        ...settingsForEveryone({
          ...DEFAULT_INSTANCE_SETTINGS,
          largeTablePeriod: { amount: 9, unit: "month" },
          revision: 0,
          limits: LIMITS,
        }),
      });
      const restore = api.wire.failWhile(method, path, () =>
        refuse(503, "unavailable", "Novi could not read this now."),
      );
      await act(async () => router.history.push(address("orders")));
      await screen.findByRole("heading", { name: "Novi could not open this table" });
      expect(api.runs).toHaveLength(0);
      restore();
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await screen.findByRole("button", { name: PHRASE });
      await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
    },
  );

  it.each(READS)(
    "asks for $what itself, though an earlier read of it is on its way",
    async (read) => {
      const api = before();
      const { router, queryClient } = openQuestion(api, "/question/new");
      await screen.findByRole("option", { name: "Orders" });
      const held = await askedBefore(api, queryClient, read);
      await act(async () => router.history.push(address("orders")));
      await screen.findByText("Opening the table");
      await waitFor(() => expect(held.count()).toBe(2));
      expect(api.runs).toHaveLength(0);
      // Its own answer opens it. The earlier one comes after, with what the sentence reads
      // besides (the tables its keys lead to), and changes nothing.
      held.release(1);
      await waitFor(() => expect(screen.queryByText("Opening the table")).toBeNull());
      await act(async () => held.end());
      await screen.findByRole("button", { name: PHRASE });
      await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
      expect(queryClient.getQueryData<TableMetadata>(ORDERS)?.large).toBe(true);
      expect(api.runs).toHaveLength(1);
    },
  );

  it("asks for both again on Retry, and lets go of what the failed attempt asked for", async () => {
    const api = before();
    const held = api.wire.hold("POST", /\/tables\/fields$/);
    const restore = api.wire.failWhile("GET", /\/settings$/, () =>
      refuse(503, "unavailable", "The settings could not be read."),
    );
    openQuestion(api, address("orders"));
    await screen.findByRole("heading", { name: "Novi could not open this table" });
    // The other half of the pair is stopped with it.
    expect(held.count()).toBe(0);
    api.tables = [large, customers];
    api.settings = { ...DEFAULT_INSTANCE_SETTINGS };
    restore();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(held.count()).toBe(1));
    expect(api.runs).toHaveLength(0);
    held.end();
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
  });

  it("is a start of its own though one on the same table is open, and each comes back as it opened", async () => {
    const api = shop(orders, customers);
    const { router } = openQuestion(api, address("orders"));
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Data: Orders" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));

    api.tables = [large, customers];
    await user.click(screen.getByRole("button", { name: "New" }));
    await user.click(await screen.findByRole("menuitem", { name: "Question" }));
    // The one used last is listed first.
    const [again] = await screen.findAllByRole("option", { name: "Orders" });
    await user.click(again as HTMLElement);
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{}, { filters: [recent()] }]));

    /** How often an opening asked for the settings; what else shows them has them held. */
    const openings = () => api.wire.callsTo("GET", /\/settings$/).length;
    expect(openings()).toBe(2);
    /** Goes `by` entries of the history, to a question with a period or without one. */
    const go = async (by: number, period: boolean) => {
      await act(async () => router.history.go(by));
      await waitFor(() =>
        expect([
          screen.queryByRole("button", { name: "Data: Orders" }) !== null,
          screen.queryByRole("button", { name: PHRASE }) !== null,
        ]).toEqual([true, period]),
      );
    };
    // Over the choice of data, from one start to the other, whose addresses are the same.
    await go(-2, false);
    await go(2, true);
    // One at a time, and after another page.
    await act(async () => router.history.back());
    await screen.findByRole("heading", { name: "New question" });
    await go(-1, false);
    await act(() => router.navigate({ to: "/" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Data: Orders" })).toBeNull());
    await go(-1, false);
    // Neither was opened anew on the way.
    expect(openings()).toBe(2);
  });

  it("keeps the question it opened when a sync changes the table meanwhile", async () => {
    const api = shop();
    const { router, queryClient } = openQuestion(api, address("orders"));
    const user = userEvent.setup();
    const phrase = await screen.findByRole("button", { name: PHRASE });
    api.tables = [{ ...large, rowEstimate: 10, large: false }, customers];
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

  const choose = async (user: ReturnType<typeof userEvent.setup>, from: string, to: string) => {
    await user.click(screen.getByRole("button", { name: `Data: ${from}` }));
    const data = await screen.findByRole("dialog", { name: "Data" });
    await user.click(await within(data).findByRole("option", { name: to }));
    return data;
  };
  const chooseOrders = async (user: ReturnType<typeof userEvent.setup>) => {
    await choose(user, "Customers", "Orders");
    await screen.findByRole("button", { name: "Data: Orders" });
  };
  /** Another large table, with the same time. */
  const archive: TableMetadata = {
    ...large,
    id: "0193b000-0000-7000-8000-00000000be02",
    name: "archive",
    displayName: "Archive",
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

  it("opens it by how it is now, not as the page holds it", async () => {
    const api = shop();
    const { queryClient } = openQuestion(api, address("customers"));
    await screen.findByRole("button", { name: "Data: Customers" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));
    // Small when the page read it, and large since.
    queryClient.setQueryData(ORDERS, orders);
    await chooseOrders(userEvent.setup());
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api).at(-1)).toEqual({ filters: [recent()] }));
    expect(api.runs.filter((run) => sourceOf(run.query) === "orders")).toHaveLength(1);
  });

  it.each(READS)(
    "opens it by $what it asks for itself, though an earlier read of it is on its way",
    async (read) => {
      const api = before();
      const { queryClient } = openQuestion(api, address("customers"));
      await screen.findByRole("button", { name: "Data: Customers" });
      await waitFor(() => expect(asked(api)).toEqual([{}]));
      const held = await askedBefore(api, queryClient, read);
      await choose(userEvent.setup(), "Customers", "Orders");
      await waitFor(() => expect(held.count()).toBe(2));
      held.release(1);
      await screen.findByRole("button", { name: PHRASE });
      await waitFor(() => expect(asked(api)).toEqual([{}, { filters: [recent()] }]));
      await act(async () => held.end());
      expect(screen.getByRole("button", { name: PHRASE })).toBeDefined();
      expect(api.runs).toHaveLength(2);
    },
  );

  it("changes nothing when it cannot know how the table opens, and offers Retry", async () => {
    const api = shop();
    openQuestion(api, address("customers"));
    await screen.findByRole("button", { name: "Data: Customers" });
    await waitFor(() => expect(asked(api)).toEqual([{}]));
    const restore = api.wire.failWhile("GET", /\/settings$/, () =>
      refuse(503, "unavailable", "The settings could not be read."),
    );
    const user = userEvent.setup();
    const data = await choose(user, "Customers", "Orders");
    expect((await within(data).findByRole("alert")).textContent).toBe(
      "Novi could not read “orders”. Try again.",
    );
    expect(asked(api)).toEqual([{}]);
    expect(screen.getByRole("button", { name: "Data: Customers" })).toBeDefined();
    restore();
    await user.click(within(data).getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: PHRASE });
    await waitFor(() => expect(asked(api)).toEqual([{}, { filters: [recent()] }]));
  });

  it("does not bring back a period the person removed", async () => {
    const api = shop(large, archive, customers);
    const { router } = openQuestion(api, address("orders"));
    const user = userEvent.setup();
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }]));
    (await screen.findByRole("button", { name: PHRASE })).focus();
    await user.keyboard("{Delete}");
    await waitFor(() => expect(asked(api)).toEqual([{ filters: [recent()] }, {}]));
    await choose(user, "Orders", "Archive");
    await screen.findByRole("button", { name: "Data: Archive" });
    await waitFor(() => expect(sourceOf(api.runs.at(-1)?.query)).toBe("archive"));
    expect(asked(api).at(-1)).toEqual({});
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();

    // Back at the question as it opened, other data opens as new again.
    router.history.back();
    await screen.findByRole("button", { name: "Data: Orders" });
    router.history.back();
    await screen.findByRole("button", { name: PHRASE });
    await choose(user, "Orders", "Archive");
    await screen.findByRole("button", { name: "Data: Archive" });
    expect(await screen.findByRole("button", { name: PHRASE })).toBeDefined();
    await choose(user, "Archive", "Customers");
    await screen.findByRole("button", { name: "Data: Customers" });
    await waitFor(() => expect(sourceOf(api.runs.at(-1)?.query)).toBe("customers"));
    expect(asked(api).at(-1)).toEqual({});
  });

  it("gives a saved question of a whole table no period on another", async () => {
    const api = shop();
    const source = { type: "table" as const, schema: null, table: "customers" };
    const query: StructuredQuery = { ...ordersQuery(), source, stages: [{}] };
    api.questions.set(ID, savedQuestion(ID, "My customers", query));
    openQuestion(api, `/question/${ID}`);
    await screen.findByRole("button", { name: "Data: Customers" });
    await chooseOrders(userEvent.setup());
    await waitFor(() => expect(sourceOf(api.runs.at(-1)?.query)).toBe("orders"));
    expect(asked(api).at(-1)).toEqual({});
    expect(screen.queryByRole("button", { name: /^Filter: / })).toBeNull();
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
      actions: {
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: false,
        delete: false,
      },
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
