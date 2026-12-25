import type { DatasourceSummary, SyncState } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { forgetRecentTables, recentTables } from "../../src/features/questions/recent.ts";
import { useBoxes } from "../visualization/harness.tsx";
import { refuse } from "../wire.ts";
import { customers, DATASOURCE, datasource, orders } from "./fixtures.tsx";
import { ANA, FakeQuestionApi, openQuestion } from "./harness.tsx";

/**
 * A table is found by its name, wherever a person looks for one: Browse
 * data asks every source at once, and the palette (Ctrl K) lists the
 * tables a question may be started on beside the content it finds. A
 * source that shows none says why, and leads whoever may mend it to where
 * they can.
 */

afterEach(() => forgetRecentTables());

const WAREHOUSE = "0193a000-0000-7000-8000-0000000000aa";
const warehouse: DatasourceSummary = { ...datasource, id: WAREHOUSE, name: "Warehouse" };
/** The fixtures' tables, with no count of rows beside their names. */
const sold = { ...orders, rowEstimate: null };
const buyers = { ...customers, rowEstimate: null };
const events = {
  ...buyers,
  id: "0193a000-0000-7000-aaaa-000000000001",
  datasourceId: WAREHOUSE,
  name: "ev_raw",
  displayName: "Events",
};
const archived = {
  ...sold,
  id: "0193a000-0000-7000-aaaa-000000000002",
  datasourceId: WAREHOUSE,
};

/** Sample data with Orders and Customers, and Warehouse with Events and an Orders of its own. */
function twoSources(): FakeQuestionApi {
  const api = new FakeQuestionApi();
  api.tables = [sold, buyers];
  api.others = [{ source: warehouse, tables: [events, archived] }];
  return api;
}

/** The names of the tables listed under a source's heading. */
const under = (source: string) =>
  within(screen.getByRole("region", { name: source }))
    .getAllByRole("link")
    .map((link) => link.textContent);

describe("Browse data", () => {
  useBoxes(1200, 800);

  it("finds tables by name in every source, and shows only the sources that have one", async () => {
    const user = userEvent.setup();
    const api = twoSources();
    openQuestion(api, "/browse");
    await screen.findByRole("link", { name: "Events" });
    const field = screen.getByRole("searchbox", { name: "Search tables" });

    // By what people call it, or by what the database does.
    await user.type(field, "ev_r");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Sample data" })).toBeNull());
    await waitFor(() => expect(under("Warehouse")).toEqual(["Events"]));
    await user.clear(field);
    await user.type(field, "ORDER");
    await waitFor(() => expect(under("Sample data")).toEqual(["Orders"]));
    await waitFor(() => expect(under("Warehouse")).toEqual(["Orders"]));

    // The server is asked, with the words and for the tables that can be built on.
    const asked = api
      .callsTo("GET", /\/table-list$/)
      .filter((call) => call.query?.get("q") === "ORDER");
    expect(asked.map((call) => call.query?.get("buildable"))).toEqual(["true", "true"]);

    await user.click(screen.getByRole("button", { name: "Clear the search" }));
    expect(document.activeElement).toBe(field);
    await waitFor(() => expect(under("Sample data")).toEqual(["Customers", "Orders"]));
    expect(under("Warehouse")).toEqual(["Events", "Orders"]);
  });

  it("says when no table matches, and never while an answer is awaited or failed", async () => {
    const user = userEvent.setup();
    const api = twoSources();
    openQuestion(api, "/browse");
    await screen.findByRole("link", { name: "Events" });
    const recover = api.wire.failWhile(
      "GET",
      new RegExp(`/datasources/${WAREHOUSE}/table-list$`),
      () => refuse(503, "unavailable", "Try later."),
    );
    await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "zebra");
    const failed = await screen.findByText("Novi could not list this data source's tables");
    expect(screen.queryByText("No table matches “zebra”.")).toBeNull();
    recover();
    await user.click(
      within(failed.closest(".ui-list-failure") as HTMLElement).getByRole("button", {
        name: "Retry",
      }),
    );
    expect(await screen.findByText("No table matches “zebra”.")).toBeDefined();
  });

  const empty = (sync: Partial<SyncState>) => {
    const api = new FakeQuestionApi();
    api.tables = [];
    api.datasource = { ...datasource, sync: { ...datasource.sync, ...sync } };
    return api;
  };

  it.each([
    ["failed", "Novi could not read this data source's tables."],
    ["unfinished", "Novi has not read all of this data source's tables."],
    ["incomplete", "Novi has not read all of this data source's tables."],
  ] as const)("says a sync is %s, and who can mend it", async (status, words) => {
    const api = empty({ status });
    openQuestion(api, "/browse");
    const note = await screen.findByText(words, { exact: false });
    expect(note.textContent).toBe(`${words} An administrator can sync it again.`);
    expect(screen.queryByText("No tables you can ask about here.")).toBeNull();
    expect(within(note).queryByRole("link")).toBeNull();
  });

  it("leads someone who manages data sources to the source whose sync failed", async () => {
    const api = empty({ status: "failed", lastError: "connect ECONNREFUSED 10.0.0.5:5432" });
    api.person = { ...ANA, isAdmin: true, can: { ...ANA.can, manageDataSources: true } };
    openQuestion(api, "/browse");
    const link = await screen.findByRole("link", { name: "See why, and sync it again" });
    expect(link.getAttribute("href")).toBe(`/admin/datasources/${DATASOURCE}`);
  });

  /** Two sources, the second of which still has the tables of an earlier sync. */
  const synced = (sync: Partial<SyncState>, manages = false) => {
    const api = twoSources();
    api.others = [
      {
        source: { ...warehouse, sync: { ...warehouse.sync, ...sync } },
        tables: [events, archived],
      },
    ];
    if (manages) {
      api.person = { ...ANA, isAdmin: true, can: { ...ANA.can, manageDataSources: true } };
    }
    openQuestion(api, "/browse");
    return api;
  };
  const YESTERDAY = "2026-12-04T10:00:00.000Z";

  it.each([
    ["failed", "Its last sync failed, so new tables may be missing."],
    ["unfinished", "Novi has not read all of this data source's tables."],
    ["incomplete", "Novi has not read all of this data source's tables."],
  ] as const)(
    "keeps the tables of a source whose sync is %s, and says so",
    async (status, words) => {
      synced({ status, lastSyncedAt: YESTERDAY });
      await screen.findByRole("link", { name: "Events" });
      const of = within(screen.getByRole("region", { name: "Warehouse" }));
      expect(of.getByText(words, { exact: false }).textContent).toBe(words);
      expect(under("Warehouse")).toEqual(["Events", "Orders"]);
      // The source that was read says nothing.
      expect(
        within(screen.getByRole("region", { name: "Sample data" })).queryByText(words),
      ).toBeNull();
    },
  );

  it("leads someone who manages data sources from the tables that are left to the repair", async () => {
    synced({ status: "failed", lastSyncedAt: YESTERDAY }, true);
    const link = await screen.findByRole("link", { name: "See why, and sync it again" });
    expect(link.getAttribute("href")).toBe(`/admin/datasources/${WAREHOUSE}`);
    expect(screen.getByRole("link", { name: "Events" })).toBeDefined();
  });

  it("says a list is incomplete when a search of it finds nothing", async () => {
    const user = userEvent.setup();
    synced({ status: "failed", lastSyncedAt: YESTERDAY });
    await screen.findByRole("link", { name: "Events" });
    const field = screen.getByRole("searchbox", { name: "Search tables" });
    await user.type(field, "zebra");
    expect(
      await screen.findByText(
        "No table matches “zebra”. The list is incomplete: Novi has not read all of Warehouse.",
      ),
    ).toBeDefined();
  });

  it("says so too where nothing was ever read, and not while a source is only read again", async () => {
    const user = userEvent.setup();
    const never = empty({ status: "running", lastSyncedAt: null });
    const first = openQuestion(never, "/browse");
    await screen.findByText("Reading its tables…");
    await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "zebra");
    await screen.findByText(
      "No table matches “zebra”. The list is incomplete: Novi has not read all of Sample data.",
    );
    first.unmount();

    synced({ status: "running", lastSyncedAt: YESTERDAY });
    await screen.findByRole("link", { name: "Events" });
    expect(screen.queryByText("Reading its tables…")).toBeNull();
    await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "zebra");
    expect(await screen.findByText("No table matches “zebra”.")).toBeDefined();
  });

  it("says a source holds nothing to ask about only once its tables were read", async () => {
    openQuestion(empty({ status: "ok" }), "/browse");
    expect(await screen.findByText("No tables you can ask about here.")).toBeDefined();
  });
});

describe("the palette", () => {
  useBoxes(1200, 800);

  /** Opens the palette and types `words`; gives its options' groups to read. */
  async function look(api: FakeQuestionApi, words: string) {
    const user = userEvent.setup();
    const opened = openQuestion(api, "/browse");
    await screen.findByRole("heading", { name: "Browse data" });
    await user.keyboard("{Control>}k{/Control}");
    const field = await screen.findByRole("combobox", { name: "Search and commands" });
    await user.type(field, words);
    return { ...opened, user, field };
  }

  it("finds a table by its name, says which source it is in, and starts a question on it", async () => {
    const api = twoSources();
    const { user, router } = await look(api, "order");
    const tables = await screen.findByRole("group", { name: "Tables" });
    expect(
      within(tables)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["OrdersSample data", "OrdersWarehouse"]);

    await user.click(within(tables).getByRole("option", { name: /Warehouse/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/question/new"));
    expect(await screen.findByRole("button", { name: "Data: Orders" })).toBeDefined();
    await waitFor(() => expect(api.runs.at(-1)?.query?.datasourceId).toBe(WAREHOUSE));
    expect(recentTables()[0]).toEqual({
      datasourceId: WAREHOUSE,
      schema: archived.schema,
      table: archived.name,
    });
  });

  it("offers no table the person may not ask about, and reads on past a part that holds none", async () => {
    const api = twoSources();
    api.tables = [{ ...sold, access: { level: "view", rowsLimited: false } }];
    api.others = [{ source: warehouse, tables: [{ ...archived, visible: false }, events] }];
    api.tablesEmptyFirst = true;
    await look(api, "e");
    const tables = await screen.findByRole("group", { name: "Tables" });
    expect(
      within(tables)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["EventsWarehouse"]);
  });

  it("shows the tables it found when the search of content fails", async () => {
    const api = twoSources();
    const recover = api.wire.failWhile("GET", /^\/api\/v1\/search$/, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    const { user, field } = await look(api, "events");
    expect(await screen.findByRole("option", { name: /^Events/ })).toBeDefined();
    const failed = await screen.findByText("Novi's server is restarting. Try again.");
    recover();
    await user.click(
      within(failed.closest(".ui-list-failure") as HTMLElement).getByRole("button", {
        name: "Retry",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull(),
    );
    expect(screen.getByRole("option", { name: /^Events/ })).toBeDefined();
    // The tables were found already: only the search that failed is asked again.
    expect(api.callsTo("GET", /^\/api\/v1\/search\/tables$/)).toHaveLength(1);
    expect(document.activeElement).toBe(field);
  });
});
