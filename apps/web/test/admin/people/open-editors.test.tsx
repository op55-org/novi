import { type DataGrant, type DataPermissions, type Expr, permissionRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { apiKey } from "../../../src/api/index.ts";
import { tablesKey } from "../../../src/api/tables.ts";
import { openApp } from "../harness.tsx";
import { choose, warehouse } from "./helpers.ts";

/**
 * An editor open on the permissions page while someone else changes what it
 * is on, and the page reads that: it stays, with what is typed in it, and
 * the save meets the server's conflict.
 */

const isCountry = (country: string): Expr => ({
  type: "call",
  fn: "=",
  args: [
    { type: "column", name: "country" },
    { type: "literal", value: country },
  ],
});

/** Support sees the customers of one country; `theirs` changes the grants as someone else would. */
async function limited(rowPolicy?: Expr) {
  const user = userEvent.setup();
  const { api, support, source } = warehouse();
  const held = api.dataGrants.get(source.id);
  if (!held) throw new Error("No grants");
  const isSupports = (grant: DataGrant) => grant.groupId === support.id;
  // The one grant on customers: with it gone, no read names the table.
  held.grants = held.grants.flatMap((grant) =>
    isSupports(grant)
      ? [rowPolicy ? { ...grant, rowPolicy } : grant]
      : grant.scope.kind === "table"
        ? []
        : [grant],
  );
  const { queryClient } = openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  const theirs = async (change: (grant: DataGrant) => DataGrant[]) => {
    held.grants = held.grants.flatMap((grant) => (isSupports(grant) ? change(grant) : [grant]));
    held.revision += 1;
    const queryKey = apiKey(permissionRoutes.data);
    await act(() => queryClient.invalidateQueries({ queryKey }));
    // Read, and drawn: a timer goes by, on which the page is told of it.
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    const [read] = queryClient.getQueriesData<DataPermissions>({ queryKey });
    expect(read?.[1]?.revision).toBe(held.revision);
  };
  const save = async () => {
    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
  };
  const savedRule = () => api.dataGrants.get(source.id)?.grants.find(isSupports)?.rowPolicy;
  return { user, api, source, queryClient, theirs, save, savedRule };
}

const RULE = "Rows of Support on Customers: Country is Italy";

/** What someone else did to the rule while its editor was open. */
const THEIRS: [string, (grant: DataGrant) => DataGrant[]][] = [
  ["changed the rule", (grant) => [{ ...grant, rowPolicy: isCountry("Spain") }]],
  ["removed the rule", ({ rowPolicy: _, ...grant }) => [grant]],
  ["removed the whole grant", () => []],
];

describe("a condition open while someone else", () => {
  for (const [what, change] of THEIRS) {
    for (const when of ["before", "after"] as const) {
      it(`${what}, ${when} something is typed, stays and is saved over theirs only when asked`, async () => {
        const { user, theirs, save, savedRule } = await limited(isCountry("Italy"));
        await user.click(await screen.findByRole("button", { name: RULE }));
        const editor = await screen.findByRole("dialog", { name: "Row condition" });
        await choose(user, "Condition", "is the person's");
        const attribute = within(editor).getByRole<HTMLInputElement>("combobox", {
          name: "Attribute",
        });
        if (when === "before") await theirs(change);
        await user.type(attribute, "coun");
        if (when === "after") await theirs(change);
        await user.type(attribute, "try");
        expect(attribute.isConnected).toBe(true);
        expect(attribute.value).toBe("country");
        await user.keyboard("{Enter}");
        const mine = "Rows of Support on Customers: Country is the person's country";
        await screen.findByRole("button", { name: mine });

        const before = savedRule();
        await save();
        const conflict = await screen.findByRole("dialog", {
          name: "Someone else saved these permissions",
        });
        expect(savedRule()).toEqual(before);
        // Both changed the one condition, or the grant: whose stands is asked.
        await user.click(within(conflict).getByRole("radio", { name: /^Yours/ }));
        await user.click(
          within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
        );
        // What it is on is named still, though the latest read may not name it.
        await screen.findByRole("button", { name: mine });
        await save();
        await screen.findByText("Saved");
        expect(savedRule()).toMatchObject({ args: [{}, { type: "attribute", name: "country" }] });
      });
    }
  }

  it("changes the grant stays while a new one is written, and is let go when it is closed", async () => {
    const { user, theirs } = await limited();
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    const attribute = within(editor).getByRole<HTMLInputElement>("combobox", { name: "Attribute" });
    await user.type(attribute, "coun");
    await theirs(() => []);
    expect(attribute.isConnected).toBe(true);
    expect(attribute.value).toBe("coun");

    // Dropped, there is nothing to keep: the page shows what is saved.
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "What Support may do on Customers" }),
      ).toBeNull(),
    );
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

it("keeps a condition open when its table's fields are read again without its column, or not at all", async () => {
  const { user, api, source, queryClient } = await limited(isCountry("Italy"));
  await user.click(await screen.findByRole("button", { name: RULE }));
  const editor = await screen.findByRole("dialog", { name: "Row condition" });
  await choose(user, "Condition", "is the person's");
  const attribute = within(editor).getByRole<HTMLInputElement>("combobox", { name: "Attribute" });
  await user.type(attribute, "coun");
  const again = () => act(() => queryClient.invalidateQueries({ queryKey: tablesKey(source.id) }));
  const tables = api.tables.get(source.id) ?? [];
  const table = tables.find((each) => each.name === "customers");
  if (!table) throw new Error("No table");
  table.fields = table.fields.filter((field) => field.name !== "country");
  await again();
  expect(attribute.isConnected).toBe(true);
  api.tables.set(
    source.id,
    tables.filter((each) => each !== table),
  );
  await again();
  expect(attribute.isConnected).toBe(true);
  expect(attribute.value).toBe("coun");
});

it("stays on the first data source when another is added before it", async () => {
  const user = userEvent.setup();
  const { api } = warehouse();
  const { queryClient } = openApp("/admin/permissions", api);
  await screen.findByRole("list", { name: "Groups on Warehouse" });
  await choose(user, "What Analysts may do on Warehouse", "can build questions");
  api.addSource("Archive", [["orders", "id:integer"]]);
  api.sources.reverse();
  await act(() => queryClient.invalidateQueries());
  await screen.findByRole("combobox", { name: "Data source" });
  expect(screen.getByRole("list", { name: "Groups on Warehouse" })).toBeTruthy();
  expect(screen.getByText("1 change not saved")).toBeTruthy();
});
