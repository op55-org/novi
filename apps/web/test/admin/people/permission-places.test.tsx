import { EVERYONE_GROUP_ID, metadataRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiKey } from "../../../src/api/index.ts";
import { openApp, refuse } from "../harness.tsx";
import { FakePeopleNovi } from "./fake.ts";
import { choose, grantsSent, warehouse } from "./helpers.ts";

/**
 * The data permissions page reads a source's grants with the tables and
 * schemas they name, never every table: a table's fields are read as any
 * table's are, once its grant shows the rows it gives; the schemas and
 * tables to add an exception on are read a part at a time with a search,
 * once the picker opens.
 */

/** A lake of 120 tables in two schemas; Everyone sees saved questions on all of it. */
function lake() {
  const api = new FakePeopleNovi();
  const analysts = api.group("Analysts");
  const names = Array.from(
    { length: 120 },
    (_, index) => `${index < 60 ? "mart" : "raw"}.t${String(index).padStart(3, "0")}`,
  );
  const source = api.addSource(
    "Lake",
    names.map((name) => [name, "id:integer", "country:string"]),
    [{ groupId: EVERYONE_GROUP_ID, datasourceId: "", scope: { kind: "source" }, level: "view" }],
  );
  return { api, analysts, source };
}

const tableReads = (api: FakePeopleNovi) => api.callsTo("GET", /\/table-list$/);
const schemaReads = (api: FakePeopleNovi) =>
  api.callsTo("GET", /\/permissions\/data\/[^/]+\/schemas$/);

async function openPicker(user: ReturnType<typeof userEvent.setup>, group: string) {
  await user.click(
    screen.getByRole("button", { name: `Different access to a table or schema for ${group}` }),
  );
  const panel = await screen.findByRole("dialog", { name: `Different access for ${group}` });
  await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
  return panel;
}

describe("the tables data permissions read", () => {
  it("reads the grants, never every table, and a named table's fields once its grant shows", async () => {
    const { api } = warehouse();
    openApp("/admin/permissions", api);
    // Support's grant on Customers gives it, so its rows are said; Everyone's gives nothing.
    await screen.findByRole("button", { name: "Limit the rows of Support on Customers" });
    expect(api.callsTo("GET", /\/datasources\/[^/]+\/tables$/)).toEqual([]);
    expect(tableReads(api)).toEqual([]);
    expect(schemaReads(api)).toEqual([]);
    expect(api.callsTo("POST", /\/tables\/fields$/).map((call) => call.body)).toEqual([
      { tables: [{ schema: null, name: "customers" }] },
    ]);
  });

  it("says when a table's fields could not be read, and reads them again on Retry", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    api.interrupts.push({
      method: "POST",
      path: /\/tables\/fields$/,
      answer: () => refuse(500, "internal", "The server failed."),
    });
    openApp("/admin/permissions", api);
    const failed = await screen.findByText(/Novi could not read Customers\./);
    await user.click(within(failed).getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    ).toBeTruthy();
  });

  it("lists the schemas, then the tables, a part at a time, read once the picker opens", async () => {
    const user = userEvent.setup();
    const { api } = lake();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Lake" });
    expect(tableReads(api)).toEqual([]);
    expect(schemaReads(api)).toEqual([]);

    await openPicker(user, "Analysts");
    const listbox = await screen.findByRole("listbox", { name: "Schema or table" });
    await within(listbox).findByRole("option", { name: "T000 mart" });
    expect(
      within(within(listbox).getByRole("group", { name: "Schemas" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["The mart schema", "The raw schema"]);
    expect(
      within(within(listbox).getByRole("group", { name: "Tables" })).getAllByRole("option"),
    ).toHaveLength(50);
    expect(within(listbox).queryByRole("option", { name: "T050 mart" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await within(listbox).findByRole("option", { name: "T050 mart" })).toBeTruthy();
    expect(within(listbox).getByRole("option", { name: "T099 raw" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show more" }));
    expect(await within(listbox).findByRole("option", { name: "T119 raw" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(tableReads(api).map((call) => call.query?.get("cursor") ?? null)).toEqual([
      null,
      expect.stringMatching(/@at-50$/),
      expect.stringMatching(/@at-100$/),
    ]);
  });

  it("searches the server's schemas and tables, and names a table it adds by its schema", async () => {
    const user = userEvent.setup();
    const { api, analysts, source } = lake();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Lake" });
    const panel = await openPicker(user, "Analysts");
    await user.type(screen.getByRole("combobox", { name: "Search tables" }), "t11");
    const listbox = screen.getByRole("listbox", { name: "Schema or table" });
    await waitFor(() =>
      expect(
        within(listbox)
          .getAllByRole("option")
          .map((option) => option.textContent),
      ).toEqual(Array.from({ length: 10 }, (_, index) => `T11${index}raw`)),
    );
    expect(tableReads(api).at(-1)?.query?.get("q")).toBe("t11");
    expect(schemaReads(api).at(-1)?.query?.get("q")).toBe("t11");

    await user.click(within(listbox).getByRole("option", { name: "T113 raw" }));
    await choose(user, "What Analysts may do there", "can build questions");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    expect(
      screen.getByRole("combobox", { name: "What Analysts may do on T113 (raw)" }).textContent,
    ).toBe("can build questions");
    // Its rows are said once its fields are read, by schema and name.
    await screen.findByRole("button", { name: "Limit the rows of Analysts on T113 (raw)" });
    expect(api.callsTo("POST", /\/tables\/fields$/).at(-1)?.body).toEqual({
      tables: [{ schema: "raw", name: "t113" }],
    });

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    expect(within(review).getByRole("listitem").textContent).toBe(
      "Analysts can build questions on T113 (raw).",
    );
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    expect(grantsSent(api)).toContainEqual({
      groupId: analysts.id,
      datasourceId: source.id,
      scope: { kind: "table", tableId: api.tableId(source.id, "t113") },
      level: "query",
    });
  });

  it("adds a schema's exception from the schemas list", async () => {
    const user = userEvent.setup();
    const { api, analysts, source } = lake();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Lake" });
    const panel = await openPicker(user, "Analysts");
    await user.click(await screen.findByRole("option", { name: "The raw schema" }));
    await choose(user, "What Analysts may do there", "can build questions");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    expect(
      screen.getByRole("combobox", { name: "What Analysts may do on the raw schema" }).textContent,
    ).toBe("can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    expect(grantsSent(api)).toContainEqual({
      groupId: analysts.id,
      datasourceId: source.id,
      scope: { kind: "schema", schema: "raw" },
      level: "query",
    });
  });

  it("says when the picker's tables could not be read, and reads them again on Retry", async () => {
    const user = userEvent.setup();
    const { api } = lake();
    api.interrupts.push({
      method: "GET",
      path: /\/table-list$/,
      answer: () => refuse(500, "internal", "The server failed."),
    });
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Lake" });
    await openPicker(user, "Analysts");
    const failed = await screen.findByText(/Novi could not read the tables\./);
    expect(failed).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("option", { name: "T000 mart" })).toBeTruthy();
    expect(screen.queryByText(/Novi could not read the tables\./)).toBeNull();
  });
});

it("keeps a table active when schemas arrive, and never submits a previous search", async () => {
  const user = userEvent.setup();
  const { api } = lake();
  const delayed = api.hold("GET", /\/schemas$/);
  openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Lake" });
  const panel = await openPicker(user, "Analysts");
  const search = screen.getByRole("combobox", { name: "Search tables" });
  const options = await screen.findByRole("listbox", { name: "Schema or table" });
  await within(options).findByRole("option", { name: "T000 mart" });
  expect(within(options).getByRole("button", { name: "Show more" })).toBeTruthy();
  expect(tableReads(api)).toHaveLength(1);
  await user.keyboard("{ArrowDown}");
  const active = () =>
    document.getElementById(search.getAttribute("aria-activedescendant") ?? "")?.textContent;
  expect(active()).toBe("T001mart");
  delayed.end();
  await screen.findByRole("option", { name: "The mart schema" });
  expect(active()).toBe("T001mart");
  await user.keyboard("{Enter}");
  const trigger = within(panel).getByRole("combobox", { name: "Schema or table" });
  expect(trigger.textContent).toBe("T001 (mart)");
  await user.click(trigger);
  await user.type(screen.getByRole("combobox", { name: "Search tables" }), "t115{Enter}");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  await screen.findByRole("option", { name: "T115 raw" });
  await user.keyboard("{Enter}");
  expect(trigger.textContent).toBe("T115 (raw)");
});

it.each(["revoke", "hide", "sync", "delete"])(
  "reconciles an open permission picker after %s",
  async (change) => {
    const { api, source } = lake();
    const { queryClient } = openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Lake" });
    await openPicker(userEvent.setup(), "Analysts");
    await screen.findByRole("option", { name: "T000 mart" });
    const target = api.tables.get(source.id)?.[0];
    if (!target) throw new Error("No table");
    if (change === "delete") {
      api.sources = [];
      api.dataGrants.delete(source.id);
    }
    if (change === "revoke") target.access = { level: "none", rowsLimited: false };
    if (change === "hide") target.visible = false;
    if (change === "sync") target.active = false;
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.tableList) }));
    await waitFor(() =>
      expect(!!screen.queryByRole("option", { name: "T000 mart" })).toBe(change === "hide"),
    );
  },
);

it("retries the failed part of the tables alone, leaving schemas and earlier choices in place", async () => {
  const { api } = lake();
  api.tableParts = [1, 0, 0];
  openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Lake" });
  const user = userEvent.setup();
  await openPicker(user, "Analysts");
  const list = within(await screen.findByRole("listbox", { name: "Schema or table" }));
  await list.findByRole("option", { name: "T000 mart" });
  api.interrupts.push({
    method: "GET",
    path: /table-list$/,
    answer: () => refuse(503, "unavailable", "Try later."),
  });
  await user.click(list.getByRole("button", { name: "Show more" }));
  const retry = await list.findByRole("button", { name: "Retry" });
  expect(list.getByRole("option", { name: "T000 mart" })).toBeTruthy();
  expect(tableReads(api)).toHaveLength(2);
  await user.click(retry);
  await list.findByRole("option", { name: "T001 mart" });
  expect(tableReads(api)).toHaveLength(5);
  expect(tableReads(api)[2]?.query?.get("cursor")).toBe(tableReads(api)[1]?.query?.get("cursor"));
  expect(schemaReads(api)).toHaveLength(1);
});

describe("finding a group among many", () => {
  const many = () => {
    const { api } = warehouse();
    for (const name of ["Finance", "Legal", "Marketing", "Operations", "Research", "Sales"]) {
      api.group(name);
    }
    return api;
  };
  const shown = (list: HTMLElement) =>
    [...list.querySelectorAll(".perm-group__name")].map((name) => name.textContent);

  it("narrows the groups on a data source by name, administrators among them", async () => {
    const user = userEvent.setup();
    openApp("/admin/permissions", many());
    const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
    expect(shown(list).at(-1)).toBe("Administrators");
    const search = screen.getByRole("searchbox", { name: "Search groups" });
    await user.type(search, "ma");
    await waitFor(() => expect(shown(list)).toEqual(["Marketing"]));
    await user.clear(search);
    await user.type(search, "admin");
    await waitFor(() => expect(shown(list)).toEqual(["Administrators"]));
  });

  it("narrows the groups on collections by name, administrators among them", async () => {
    const user = userEvent.setup();
    openApp("/admin/permissions/collections", many());
    const list = await screen.findByRole("list", { name: "Groups on collections" });
    expect(shown(list).at(-1)).toBe("Administrators");
    const search = screen.getByRole("searchbox", { name: "Search groups" });
    await user.type(search, "le");
    await waitFor(() => expect(shown(list)).toEqual(["Legal", "Sales"]));
    await user.clear(search);
    await user.type(search, "admin");
    await waitFor(() => expect(shown(list)).toEqual(["Administrators"]));
  });

  it("offers no search where the groups are few, and the choice of a source only among several", async () => {
    openApp("/admin/permissions", warehouse().api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    expect(screen.queryByRole("searchbox", { name: "Search groups" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Data source" })).toBeNull();
  });
});
