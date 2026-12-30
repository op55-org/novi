import { call, col, type DatasourceSummary, metadataRoutes, type TableMetadata } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { forgetRecentTables, rememberTable } from "../../src/features/questions/recent.ts";
import { newQuestionSearch } from "../../src/features/questions/start.ts";
import { observers } from "../observers.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { customers, DATASOURCE, datasource, orders } from "./fixtures.tsx";
import { FakeQuestionApi, openQuestion } from "./harness.tsx";
import { add, ORDERS, onOrders, ran, said, shop } from "./shop.tsx";

/**
 * The tables a question is built on, read in parts: "New question" lists
 * each data source's tables a part at a time in a group of its own, those
 * used recently first as the server says of them now; and a choice that
 * adds a table (the question's data, a join) is made once that table is
 * read, saying meanwhile that it is opening, taking no second choice, and
 * ending when the person leaves.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  forgetRecentTables();
});

const WAREHOUSE = "0193a000-0000-7000-8000-0000000000aa";
const warehouse: DatasourceSummary = { ...datasource, id: WAREHOUSE, name: "Warehouse" };

/** `count` tables like Customers of a source, named `prefix` and a number from 001. */
function many(count: number, datasourceId: string, prefix: string, label: string) {
  return Array.from({ length: count }, (_, index): TableMetadata => {
    const n = String(index + 1).padStart(3, "0");
    return {
      ...customers,
      id: `0193a000-0000-7000-a${datasourceId.slice(-3)}-${String(index + 1).padStart(12, "0")}`,
      datasourceId,
      name: `${prefix}${n}`,
      displayName: `${label} ${n}`,
    };
  });
}

/** The cursors each request for a source's tables carried, in order. */
const asked = (api: FakeQuestionApi, id: string) =>
  api
    .callsTo("GET", new RegExp(`/datasources/${id}/table-list$`))
    .map((call) => call.query?.get("cursor") ?? null);

/** The names of the options of a group of the list of data, in order. */
const listed = (name: string) =>
  within(within(screen.getByRole("listbox", { name: "Data" })).getByRole("group", { name }))
    .getAllByRole("option")
    .map((option) => option.textContent);

/** The end of a group of the list of data, by its place among the groups. */
const endOf = (place: number) =>
  `[role=listbox] > [role=group]:nth-child(${place}) .question-data__part-end`;

describe("New question", () => {
  useBoxes(1200, 800);

  it("keeps a source named Recently used separate from the recent tables", async () => {
    const api = new FakeQuestionApi();
    api.others = [
      {
        source: { ...warehouse, name: "Recently used" },
        tables: many(12, WAREHOUSE, "w", "Event"),
      },
    ];
    rememberTable({ datasourceId: DATASOURCE, schema: orders.schema, table: orders.name });
    openQuestion(api, "/question/new");
    await screen.findByRole("option", { name: "Orders (Sample data)" });
    await screen.findByRole("option", { name: "Event 012" });
    expect(
      screen
        .getAllByRole("group", { name: "Recently used" })
        .map((group) => within(group).getAllByRole("option").length),
    ).toEqual([1, 12]);
  });

  it("distinguishes tables with the same name across schemas", async () => {
    const api = new FakeQuestionApi();
    api.tables = [
      { ...orders, schema: "sales" },
      { ...orders, id: customers.id, schema: "archive" },
    ];
    openQuestion(api, "/question/new");
    expect(await screen.findByRole("option", { name: "Orders (sales)" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Orders (archive)" })).toBeTruthy();
  });

  it("lists each source's tables in a group of its own, each read on at its own end", async () => {
    const api = new FakeQuestionApi();
    api.tables = [orders, customers, ...many(60, DATASOURCE, "t", "Table")];
    api.others = [{ source: warehouse, tables: many(70, WAREHOUSE, "w", "Event") }];
    const seen = observers();
    vi.stubGlobal("IntersectionObserver", seen.Observer);
    openQuestion(api, "/question/new");
    await waitFor(() => expect(listed("Sample data")).toHaveLength(50));
    await waitFor(() => expect(listed("Warehouse")).toHaveLength(50));
    // By name, as the server lists them: Customers, Orders, then the first 48 of the others.
    expect(listed("Sample data").slice(0, 3)).toEqual(["Customers", "Orders", "Table 001"]);
    expect(asked(api, DATASOURCE)).toEqual([null]);
    expect(asked(api, WAREHOUSE)).toEqual([null]);

    // The second group's end comes into view: its next part, and the first group's stays as it is.
    seen.show(endOf(2));
    await waitFor(() => expect(listed("Warehouse")).toHaveLength(70));
    expect(listed("Warehouse").at(-1)).toBe("Event 070");
    expect(asked(api, WAREHOUSE)).toEqual([null, expect.stringMatching(/@at-50$/)]);
    expect(asked(api, DATASOURCE)).toEqual([null]);
    seen.show(endOf(1));
    await waitFor(() => expect(listed("Sample data")).toHaveLength(62));
    expect(asked(api, DATASOURCE)).toEqual([null, expect.stringMatching(/@at-50$/)]);

    // A search asks every source again, from its first part, for what is typed.
    const user = userEvent.setup();
    await user.type(
      screen.getByRole("combobox", { name: "Search tables and saved questions" }),
      "05",
    );
    const searched = () =>
      api
        .callsTo("GET", /\/table-list$/)
        .filter((call) => call.query?.get("q") === "05")
        .map((call) => [call.path, call.query?.get("cursor") ?? null]);
    await waitFor(() =>
      expect(searched()).toEqual(
        expect.arrayContaining([
          [`/api/v1/datasources/${DATASOURCE}/table-list`, null],
          [`/api/v1/datasources/${WAREHOUSE}/table-list`, null],
        ]),
      ),
    );
    expect(searched()).toHaveLength(2);
    // Table 005, then Table 050 to 059; the same of the Warehouse's.
    await waitFor(() => expect(listed("Sample data")).toHaveLength(11));
    expect(listed("Sample data").slice(0, 2)).toEqual(["Table 005", "Table 050"]);
    expect(listed("Warehouse")).toHaveLength(11);
  });

  it("keeps the active table when a part arrives in a group above it", async () => {
    const api = new FakeQuestionApi();
    api.tables = [orders, customers, ...many(60, DATASOURCE, "t", "Table")];
    api.others = [{ source: warehouse, tables: many(3, WAREHOUSE, "w", "Event") }];
    const seen = observers();
    vi.stubGlobal("IntersectionObserver", seen.Observer);
    openQuestion(api, "/question/new");
    await waitFor(() => expect(listed("Warehouse")).toHaveLength(3));
    await waitFor(() => expect(listed("Sample data")).toHaveLength(50));
    const field = screen.getByRole("combobox", { name: "Search tables and saved questions" });
    const active = () =>
      document.getElementById(field.getAttribute("aria-activedescendant") ?? "")?.textContent;
    const user = userEvent.setup();
    field.focus();
    // To the second of the Warehouse's tables, past the first group's fifty.
    for (let step = 0; step < 51; step++) await user.keyboard("{ArrowDown}");
    expect(active()).toBe("Event 002");

    seen.show(endOf(1));
    await waitFor(() => expect(listed("Sample data")).toHaveLength(62));
    expect(active()).toBe("Event 002");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        api.callsTo("POST", new RegExp(`/datasources/${WAREHOUSE}/tables/fields$`)),
      ).not.toEqual([]),
    );
  });

  it("offers the tables shown in the data model the person may build on", async () => {
    const api = new FakeQuestionApi();
    api.tables = [
      orders,
      { ...customers, visible: false },
      {
        ...many(1, DATASOURCE, "t", "Table")[0],
        access: { level: "view", rowsLimited: false },
      } as TableMetadata,
    ];
    openQuestion(api, "/question/new");
    await waitFor(() => expect(listed("Sample data")).toEqual(["Orders"]));
    expect(api.callsTo("GET", /\/table-list$/).map((call) => call.query?.get("buildable"))).toEqual(
      ["true"],
    );
  });

  it("lists the tables used recently first, as the server says of each now", async () => {
    const api = new FakeQuestionApi();
    // Customers is hidden in the data model since, and Legacy is gone.
    api.tables = [orders, { ...customers, visible: false }];
    api.others = [{ source: warehouse, tables: many(2, WAREHOUSE, "w", "Event") }];
    rememberTable({ datasourceId: DATASOURCE, schema: null, table: "legacy" });
    rememberTable({ datasourceId: WAREHOUSE, schema: null, table: "w002" });
    rememberTable({ datasourceId: DATASOURCE, schema: null, table: "customers" });
    rememberTable({ datasourceId: DATASOURCE, schema: null, table: "orders" });
    openQuestion(api, "/question/new");
    await waitFor(() =>
      expect(listed("Recently used")).toEqual(["Orders (Sample data)", "Event 002 (Warehouse)"]),
    );
    expect(
      screen.getByRole("listbox", { name: "Data" }).querySelector("[role=group]")?.textContent,
    ).toContain("Recently used");
    // Each source's remembered tables are read by name, together.
    const reads = api.callsTo("POST", /\/tables\/fields$/).map((call) => [call.path, call.body]);
    expect(reads).toEqual(
      expect.arrayContaining([
        [
          `/api/v1/datasources/${DATASOURCE}/tables/fields`,
          {
            tables: [
              { schema: null, name: "orders" },
              { schema: null, name: "customers" },
              { schema: null, name: "legacy" },
            ],
          },
        ],
        [
          `/api/v1/datasources/${WAREHOUSE}/tables/fields`,
          { tables: [{ schema: null, name: "w002" }] },
        ],
      ]),
    );
    expect(reads).toHaveLength(2);
  });
});

describe("a choice that adds a table", () => {
  useBoxes(1200, 800);

  it("joins it once it is read: it says so meanwhile, and takes no second choice", async () => {
    const { api, user } = await onOrders();
    const before = api.runs.length;
    const held = api.wire.hold("POST", /\/tables\/fields$/);
    const popover = await add(user, "Data from another table");
    const list = within(popover).getByRole("listbox", { name: "Data" });
    await user.click(await within(list).findByRole("option", { name: /^Reviews/ }));
    await waitFor(() => expect(held.count()).toBe(1));
    expect(within(list).getByRole("option", { name: /^Reviews/ }).textContent).toContain(
      "Opening…",
    );
    expect(list.getAttribute("aria-busy")).toBe("true");
    expect(api.callsTo("POST", /\/tables\/fields$/).at(-1)?.body).toEqual({
      tables: [{ schema: null, name: "reviews" }],
    });

    // Another choice meanwhile does nothing.
    await user.click(within(list).getByRole("option", { name: /^Customers/ }));
    expect(held.count()).toBe(1);
    expect(api.runs).toHaveLength(before);

    // Read: Reviews has no key to Orders, so a column of each is asked for.
    held.end();
    expect(await screen.findByRole("button", { name: "Add Reviews" })).toBeDefined();
    expect(said(api)).toBe("Orders");
  });

  it("ends when the person leaves: nothing is added, and its read is stopped", async () => {
    const { api, user } = await onOrders();
    const before = api.runs.length;
    const held = api.wire.hold("POST", /\/tables\/fields$/);
    const popover = await add(user, "Data from another table");
    await user.click(await within(popover).findByRole("option", { name: /^Reviews/ }));
    await waitFor(() => expect(held.count()).toBe(1));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add" })).toBeNull());
    // Its request was stopped: nothing waits for it any more.
    await waitFor(() => expect(held.count()).toBe(0));
    held.end();
    expect(api.runs).toHaveLength(before);
    expect(screen.queryByRole("button", { name: /^Data from another table/ })).toBeNull();
  });

  it("changes the question's data once the table is read", async () => {
    const { api, user } = await onOrders();
    const held = api.wire.hold("POST", /\/tables\/fields$/);
    await user.click(screen.getByRole("button", { name: "Data: Orders" }));
    const list = await screen.findByRole("listbox", { name: "Data" });
    await user.click(await within(list).findByRole("option", { name: /^Reviews/ }));
    await waitFor(() => expect(held.count()).toBe(1));
    expect(within(list).getByRole("option", { name: /^Reviews/ }).textContent).toContain(
      "Opening…",
    );
    expect(screen.getByRole("button", { name: "Data: Orders" })).toBeDefined();

    held.end();
    expect(await screen.findByRole("button", { name: "Data: Reviews" })).toBeDefined();
    await waitFor(() =>
      expect(ran(api).source).toEqual({ type: "table", schema: null, table: "reviews" }),
    );
  });

  it("joins a table through its key once the table and the one its key leads to are read", async () => {
    const api = shop();
    const { user } = await onOrders(api);
    const reads = () => api.callsTo("POST", /\/tables\/fields$/).length;
    const before = reads();
    const popover = await add(user, "Data from another table");
    await user.click(await within(popover).findByRole("option", { name: /^Customers/ }));
    await screen.findByRole("button", { name: "Data from another table: Customers" });
    // Customers was read with Orders, for the key between them: nothing more is asked for.
    expect(reads()).toBe(before);
  });

  /** A new question on `table`. */
  const onTable = async (table: "customers" | "reviews", name: string) => {
    const api = shop();
    openQuestion(
      api,
      `/question/new?${new URLSearchParams(newQuestionSearch(DATASOURCE, { schema: null, name: table }))}`,
    );
    await screen.findByRole("button", { name: `Data: ${name}` });
    return { api, user: userEvent.setup() };
  };

  it("joins a table whose own key leads to the question's, known once it is read", async () => {
    const { api, user } = await onTable("customers", "Customers");
    const popover = await add(user, "Data from another table");
    await user.click(await within(popover).findByRole("option", { name: /^Orders/ }));
    await screen.findByRole("button", { name: "Data from another table: Orders" });
    await waitFor(() =>
      expect(ran(api).stages[0]?.joins?.[0]?.on).toEqual(
        call("=", [col("id"), col("customer_id", { join: "orders" })]),
      ),
    );
  });

  it("joins by the keys of the question as it is by then, not of the one it was chosen for", async () => {
    const { api, user } = await onTable("reviews", "Reviews");
    await user.click(screen.getByRole("button", { name: "Data: Reviews" }));
    const list = await screen.findByRole("listbox", { name: "Data" });
    await user.click(await within(list).findByRole("option", { name: /^Customers/ }));
    await waitFor(() => expect(said(api)).toBe("Customers"));
    const held = api.wire.hold("POST", /\/tables\/fields$/);
    const popover = await add(user, "Data from another table");
    await user.click(await within(popover).findByRole("option", { name: /^Orders/ }));
    await waitFor(() => expect(held.count()).toBe(1));
    // Taken back while Orders is read: Reviews, which no key links to Orders.
    within(popover).getByRole("button", { name: "Back" }).focus();
    await user.keyboard("{Control>}z{/Control}");
    await screen.findByRole("button", { name: "Data: Reviews" });
    held.end();
    await held.landed();
    // Nothing was added, and other data can be chosen.
    expect(await within(popover).findByRole("listbox", { name: "Data" })).toBeDefined();
    await waitFor(() => expect(said(api)).toBe("Reviews"));
    expect(screen.queryByRole("button", { name: /^Data from another table/ })).toBeNull();
  });
});

describe("a failed part", () => {
  useBoxes(1200, 800);
  it.each(["browse", "picker", "join", "sql"])(
    "keeps the rows and retries only the failed cursor in %s",
    async (mode) => {
      const api = shop();
      api.tables.push(...many(60, DATASOURCE, "t", "Table"));
      api.tableParts = [15, 0, 0];
      const seen = observers();
      vi.stubGlobal("IntersectionObserver", seen.Observer);
      const user = userEvent.setup();
      if (mode === "join") {
        await onOrders(api);
        await add(user, "Data from another table");
      } else {
        openQuestion(
          api,
          mode === "browse"
            ? "/browse"
            : mode === "sql"
              ? "/question/new?mode=sql"
              : "/question/new",
        );
        if (mode === "sql") await user.click(await screen.findByRole("button", { name: "Tables" }));
      }
      const first = mode === "sql" ? "t001" : "Table 001";
      const row = await screen.findByText(first);
      expect(asked(api, DATASOURCE)).toEqual([null]);
      const fail = api.wire.failWhile("GET", /table-list$/, () =>
        refuse(503, "unavailable", "Try later."),
      );
      seen.show(".ui-load-more");
      const retry = await screen.findByRole("button", { name: "Retry" });
      expect(row.isConnected).toBe(true);
      seen.show(".ui-load-more");
      expect(asked(api, DATASOURCE)).toHaveLength(2);
      fail();
      await user.click(retry);
      await screen.findByText(mode === "sql" ? "t060" : "Table 060");
      const requests = asked(api, DATASOURCE);
      expect(requests[1]).toBeTruthy();
      expect(requests.slice(0, 3)).toEqual([null, requests[1], requests[1]]);
      expect(requests).toHaveLength(5);
      expect(new Set(requests).size).toBe(4);
    },
  );
});

describe.each(["browse", "picker", "join", "sql"])("a change while %s is open", (mode) => {
  useBoxes(1200, 800);
  it.each(["revoke", "hide", "sync", "delete"])(
    "reconciles the open choices after %s",
    async (change) => {
      const api = shop();
      const [target] = many(1, DATASOURCE, "stock", "Stock");
      if (!target) throw new Error("No table");
      api.tables.push(target);
      const user = userEvent.setup();
      const { queryClient } = openQuestion(
        api,
        mode === "join"
          ? ORDERS
          : mode === "browse"
            ? "/browse"
            : mode === "sql"
              ? "/question/new?mode=sql"
              : "/question/new",
      );
      if (mode === "join") await add(user, "Data from another table");
      if (mode === "sql") await user.click(await screen.findByRole("button", { name: "Tables" }));
      const name = mode === "sql" ? "stock001" : "Stock 001";
      await screen.findByText(name);
      if (change === "delete")
        api.wire.failWhile("GET", /table-list$/, () =>
          refuse(404, "not-found", "There is no such data source."),
        );
      if (change === "revoke") target.access = { level: "none", rowsLimited: false };
      if (change === "hide") target.visible = false;
      if (change === "sync") target.active = false;
      await act(() =>
        queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.tableList) }),
      );
      await waitFor(() =>
        expect(!!screen.queryByText(name)).toBe(change === "hide" && mode === "sql"),
      );
      if (change === "delete")
        expect(await screen.findByText("There is no such data source.")).toBeTruthy();
    },
  );
});

it("withdraws a refused table from the sentence, the picker and recently used before Back", async () => {
  const api = shop();
  const user = userEvent.setup();
  const { router } = openQuestion(api, "/question/new");
  await user.click(await screen.findByRole("option", { name: "Orders" }));
  await waitFor(() => expect(api.runs).toHaveLength(1));
  await act(() => router.history.back());
  await screen.findByRole("option", { name: "Orders (Sample data)" });
  api.tables = api.tables.filter((table) => table.name !== orders.name);
  await user.click(screen.getByRole("option", { name: "Orders" }));
  await waitFor(() => expect(api.callsTo("POST", /tables\/fields$/).length).toBeGreaterThan(1));
  await screen.findByText(/does not exist or you cannot see it/);
  await user.click(screen.getByRole("button", { name: "Add a grouping" }));
  expect(screen.queryByRole("option", { name: /^Status/ })).toBeNull();
  await user.keyboard("{Escape}");
  await act(() => router.history.back());
  await screen.findByRole("option", { name: "Customers" });
  expect(screen.queryByRole("option", { name: /^Orders/ })).toBeNull();
});

describe("a refusal after listing data", () => {
  useBoxes(1200, 800);
  it.each(["picker", "join"])(
    "retires table, recent and saved choices before an older %s search answers",
    async (mode) => {
      const api = shop();
      const user = userEvent.setup();
      const { router } = openQuestion(api, mode === "join" ? ORDERS : "/question/new");
      if (mode === "join") {
        await screen.findByRole("button", { name: "Data: Orders" });
        await add(user, "Data from another table");
      }
      const input = await screen.findByPlaceholderText("Search tables and saved questions");
      await screen.findByRole("option", { name: "Big customers My items" });
      const held = api.wire.hold("GET", /table-list$/);
      await user.type(input, "customers");
      await waitFor(() => expect(held.count()).toBe(1));
      const saved = await screen.findByRole("option", { name: "Big customers My items" });
      api.tables = api.tables.filter((table) => table.name !== "customers");
      await user.click(saved);
      await waitFor(() =>
        expect(api.callsTo("POST", /\/questions\/read$/).length).toBeGreaterThan(0),
      );
      if (mode === "picker") {
        await screen.findByText(/You do not have access to the data this reads/);
        await act(() => router.history.back());
      }
      await screen.findByText(/Looking for tables/);
      held.end();
      await waitFor(() => expect(screen.queryByText(/Looking for tables/)).toBeNull());
      expect(screen.queryByRole("option", { name: /customers/i })).toBeNull();
      expect(asked(api, DATASOURCE).length).toBeGreaterThan(2);
    },
  );
  it.each(["view", "hidden"])(
    "rechecks a cold %s choice on Back and preserves saved uses",
    async (change) => {
      const api = shop();
      const user = userEvent.setup();
      const { router } = openQuestion(api, "/question/new");
      const option = await screen.findByRole("option", { name: "Customers" });
      api.tables = api.tables.map(
        (table): TableMetadata =>
          table.name === "customers"
            ? {
                ...table,
                visible: change !== "hidden",
                access: { ...table.access, level: change === "view" ? "view" : "query" },
                accessKey: change,
              }
            : table,
      );
      await user.click(option);
      if (change === "view") await screen.findByText(/access to build questions/);
      else await waitFor(() => expect(api.runs).toHaveLength(1));
      const held = api.wire.hold("GET", /table-list$/);
      await act(() => router.history.back());
      await screen.findByText(/Looking for tables/);
      held.end();
      await waitFor(() => expect(screen.queryByText(/Looking for tables/)).toBeNull());
      await screen.findByRole("option", { name: "Orders" });
      expect(screen.queryByRole("option", { name: /^Customers/ })).toBeNull();
      expect(!!screen.queryByRole("option", { name: "Big customers My items" })).toBe(
        change === "hidden",
      );
      expect(asked(api, DATASOURCE).length).toBeGreaterThan(1);
    },
  );
});
