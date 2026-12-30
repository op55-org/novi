import {
  attr,
  call,
  col,
  type DataGrant,
  EVERYONE_GROUP_ID,
  lit,
  permissionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { builtinFunctions } from "@novi/query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../../src/api/index.ts";
import { pickCollection } from "../../pick.ts";
import { ok, openApp, refuse } from "../harness.tsx";
import { collection, FakePeopleNovi } from "./fake.ts";
import { choose, grantsSent, warehouse } from "./helpers.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("data permissions", () => {
  it("says each group's access as a sentence, with what differs under it", async () => {
    const { api } = warehouse();
    openApp("/admin/permissions", api);
    const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
    const level = within(list).getByRole("combobox", { name: "What Everyone may do on Warehouse" });
    expect(level.textContent).toBe("can see saved questions");
    expect(
      within(list).getByRole("combobox", { name: "What Analysts may do on Warehouse" }).textContent,
    ).toBe("cannot see anything");
    // Customers differs for Everyone, and is Support's only grant.
    expect(
      within(list).getByRole("combobox", { name: "What Everyone may do on Customers" }).textContent,
    ).toBe("cannot see anything");
    expect(
      within(list).getByRole("combobox", { name: "What Support may do on Customers" }).textContent,
    ).toBe("can see saved questions");
    expect(within(list).getByText(/can do everything/).textContent).toBe(
      "Administrators can do everything",
    );
  });

  it("does not claim SQL where an exception or a row policy takes it away, and keeps the choice", async () => {
    const user = userEvent.setup();
    const { api, support, source, orders } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // Support may write SQL on the source, but sees only saved questions of orders.
    held.grants = [
      ...held.grants.filter((grant) => grant.groupId !== support.id),
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "source" },
        level: "query",
        native: true,
      },
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: orders },
        level: "view",
      },
    ];
    openApp("/admin/permissions", api);
    const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
    const level = within(list).getByRole("combobox", { name: "What Support may do on Warehouse" });
    expect(level.textContent).toBe("can build questions");
    // Saved questions written in SQL are still Support's to see: only writing it is lost.
    expect(
      within(list).getByText("Different access to a table takes away writing SQL."),
    ).toBeTruthy();
    // What was chosen is still what the list marks, and can be changed.
    await user.click(level);
    expect(
      (
        await screen.findByRole("option", { name: "can build questions and write SQL" })
      ).getAttribute("aria-selected"),
    ).toBe("true");
    await user.keyboard("{Escape}");

    // A table closed to Support takes away those questions too.
    await choose(user, "What Support may do on Orders", "cannot see anything");
    expect(
      within(list).getByText(
        "Different access to a table takes away writing SQL and seeing questions written in it.",
      ),
    ).toBeTruthy();

    // Without the exception, the sentence says SQL again.
    await user.click(
      within(list).getByRole("button", { name: "Remove Support's different access to Orders" }),
    );
    expect(level.textContent).toBe("can build questions and write SQL");
    expect(within(list).queryByText(/takes away/)).toBeNull();

    // A row policy takes away both.
    await user.click(
      within(list).getByRole("button", {
        name: "Different access to a table or schema for Support",
      }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Support" });
    await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
    await user.click(await screen.findByRole("option", { name: "Customers" }));
    await choose(user, "What Support may do there", "can build questions");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    await user.click(
      within(list).getByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    await user.type(within(editor).getByRole("combobox", { name: "Attribute" }), "country");
    await user.click(within(editor).getByRole("button", { name: "Limit rows" }));
    expect(
      await within(list).findByText(
        "A row policy takes away writing SQL and seeing questions written in it.",
      ),
    ).toBeTruthy();
    expect(level.textContent).toBe("can build questions");

    // The source closed, the table stays open: whoever hears the page is told no more than that.
    await choose(user, "What Support may do on Warehouse", "cannot see anything");
    await screen.findByText("Support cannot see anything on the rest of Warehouse. Not saved yet.");
  });

  it("offers a row policy only the conditions the data source can compute", async () => {
    const user = userEvent.setup();
    const { api, source } = warehouse();
    source.functions = builtinFunctions()
      .list()
      .map((def) => def.name)
      .filter((name) => name !== "contains");
    openApp("/admin/permissions", api);
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    await user.click(within(editor).getByRole("combobox", { name: "Condition" }));
    expect(await screen.findByRole("option", { name: "starts with" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "contains" })).toBeNull();
  });

  it("marks a stored condition the data source cannot compute, and saves its mend with the change one came to make", async () => {
    const user = userEvent.setup();
    const { api, source, support, customers } = warehouse();
    source.functions = builtinFunctions()
      .list()
      .map((def) => def.name)
      .filter((name) => name !== "contains");
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // As it was saved when the source's engine, or the build, had the function.
    held.grants = held.grants.map((grant) =>
      grant.groupId === support.id
        ? { ...grant, rowPolicy: call("contains", [col("country"), lit("land")]) }
        : grant,
    );
    openApp("/admin/permissions", api);
    const marked = await screen.findByRole("button", {
      name: /^Rows of Support on Customers: Country contains .*, has a problem$/,
    });
    const why = screen.getByText("This data source cannot compute Contains.");
    expect(marked.getAttribute("aria-describedby")?.split(" ")).toContain(why.id);

    // What one came for: refused with the policy as it is, in words that say whose and which.
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    let review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    expect((await within(review).findByRole("alert")).textContent).toContain(
      "The row policy of Support on Customers cannot be saved: This data source cannot compute Contains. Change that condition or remove it, then save again.",
    );
    await user.click(within(review).getByRole("button", { name: "Cancel" }));

    // Changed to one it can compute, both are saved at once.
    await user.click(marked);
    const editor = await screen.findByRole("dialog", { name: "Row condition" });
    await user.click(within(editor).getByRole("combobox", { name: "Condition" }));
    await user.click(await screen.findByRole("option", { name: "starts with" }));
    await user.click(within(editor).getByRole("button", { name: "Update" }));
    expect(screen.queryByText("This data source cannot compute Contains.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    review = await screen.findByRole("dialog", { name: "Save 2 changes?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.dataGrants.get(source.id)?.revision).toBe(held.revision + 1));
    const saved = grantsSent(api).find(
      (grant) =>
        grant.scope.kind === "table" && grant.scope.tableId === customers && grant.rowPolicy,
    );
    expect(saved?.rowPolicy).toMatchObject({ fn: "starts-with" });
  });

  it.each([
    { how: "a table is closed to it", differs: { level: "none" as const } },
    {
      how: "its rows of a table are limited",
      differs: {
        level: "query" as const,
        rowPolicy: call("=", [col("country"), attr("country")]),
      },
    },
  ])(
    "says a group that writes no SQL stops seeing questions in it once $how",
    async ({ differs }) => {
      const user = userEvent.setup();
      const { api, support, source, customers } = warehouse();
      const held = api.dataGrants.get(source.id);
      if (!held) throw new Error("No grants");
      held.grants = [
        {
          groupId: support.id,
          datasourceId: source.id,
          scope: { kind: "source" },
          level: "query",
        },
        {
          groupId: support.id,
          datasourceId: source.id,
          scope: { kind: "table", tableId: customers },
          ...differs,
        },
      ];
      openApp("/admin/permissions", api);
      const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
      expect(
        within(list).getByRole("combobox", { name: "What Support may do on Warehouse" })
          .textContent,
      ).toBe("can build questions");
      // In the words of One person.
      expect(
        within(list).getByText("Cannot see questions written in SQL on Warehouse."),
      ).toBeTruthy();
      await user.click(
        within(list).getByRole("button", {
          name: "Remove Support's different access to Customers",
        }),
      );
      expect(within(list).queryByText(/written in SQL/)).toBeNull();
    },
  );

  it("says a group keeps the SQL Everyone gives, and its own setting as it is", async () => {
    const user = userEvent.setup();
    const { api, support, source, customers } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    const whole = {
      datasourceId: source.id,
      scope: { kind: "source" as const },
      level: "query" as const,
      native: true,
    };
    held.grants = [
      { ...whole, groupId: EVERYONE_GROUP_ID },
      { ...whole, groupId: support.id },
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: customers },
        level: "none",
      },
    ];
    openApp("/admin/permissions", api);
    const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
    const level = within(list).getByRole("combobox", { name: "What Support may do on Warehouse" });
    expect(level.textContent).toBe("can build questions");
    expect(
      within(list).getByText(
        "Can still write SQL: Everyone can build questions and write SQL on Warehouse, and everyone in Support is in Everyone.",
      ),
    ).toBeTruthy();
    expect(within(list).queryByText(/takes away/)).toBeNull();

    // Taken from Everyone, it is taken from Support, whose own setting stays.
    await choose(user, "What Everyone may do on Warehouse", "cannot see anything");
    expect(
      within(list).getByText(
        "Different access to a table takes away writing SQL and seeing questions written in it.",
      ),
    ).toBeTruthy();
    expect(within(list).queryByText(/Can still/)).toBeNull();
    expect(level.textContent).toBe("can build questions");
  });

  it("shows a grant that gives what the wider one gives, marked, and removes it when asked", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // Everyone's own grant on orders gives what its grant on the source gives.
    held.grants = [
      ...held.grants,
      {
        groupId: EVERYONE_GROUP_ID,
        datasourceId: source.id,
        scope: { kind: "table", tableId: orders },
        level: "view",
      },
    ];
    openApp("/admin/permissions", api);
    const list = await screen.findByRole("list", { name: "Groups on Warehouse" });
    const exceptions = within(list).getByRole("list", { name: "Where Everyone's access differs" });
    const ordersRow = within(exceptions)
      .getByRole("combobox", { name: "What Everyone may do on Orders" })
      .closest("li");
    if (!ordersRow) throw new Error("No row for orders");
    expect(within(ordersRow).getByText("Changes nothing")).toBeTruthy();
    expect(
      within(exceptions)
        .getByRole("combobox", { name: "What Everyone may do on Customers" })
        .closest("li")?.textContent,
    ).not.toContain("Changes nothing");

    // Lowering the source leaves it giving what it gave: no longer the same.
    await choose(user, "What Everyone may do on Warehouse", "cannot see anything");
    expect(within(ordersRow).queryByText("Changes nothing")).toBeNull();
    expect(
      within(exceptions).getByRole("combobox", { name: "What Everyone may do on Orders" })
        .textContent,
    ).toBe("can see saved questions");
    await choose(user, "What Everyone may do on Warehouse", "can see saved questions");
    expect(within(ordersRow).getByText("Changes nothing")).toBeTruthy();

    // Removing it is the administrator's choice, saved like any other.
    await user.click(
      within(exceptions).getByRole("button", {
        name: "Remove Everyone's different access to Orders",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    // It gave what the wider grant gives: removing it changes nothing, and says so first.
    expect(within(review).getByRole("listitem").textContent).toBe(
      "Changes nothing for Everyone: its wider grants give the same.",
    );
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    expect(
      grantsSent(api).some(
        (grant) => grant.scope.kind === "table" && grant.scope.tableId === orders,
      ),
    ).toBe(false);
  });

  it("changes levels on the source, a table, and SQL, lists them, and saves them together", async () => {
    const user = userEvent.setup();
    const { api, analysts, source, orders } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });

    await choose(user, "What Analysts may do on Warehouse", "can build questions and write SQL");
    expect(
      screen.getByText("Analysts can build questions and write SQL on Warehouse. Not saved yet."),
    ).toBeTruthy();

    await user.click(
      screen.getByRole("button", { name: "Different access to a table or schema for Analysts" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Analysts" });
    await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
    await user.click(await screen.findByRole("option", { name: "Orders" }));
    await choose(user, "What Analysts may do there", "can see saved questions");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    expect(
      screen.getByRole("combobox", { name: "What Analysts may do on Orders" }).textContent,
    ).toBe("can see saved questions");

    const bar = screen.getByRole("region", { name: "Changes not saved" });
    expect(within(bar).getByText("2 changes not saved")).toBeTruthy();
    await user.click(within(bar).getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 2 changes?" });
    expect(
      within(review)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      // The table's exception takes the SQL just chosen away again.
      "Analysts can build questions on the rest of Warehouse.",
      "Analysts can see saved questions on Orders.Analysts can only see questions written in SQL on Warehouse.",
    ]);
    expect(api.callsTo("PUT", /permissions/)).toHaveLength(0);
    await user.click(within(review).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Changes not saved" })).toBeNull(),
    );
    const sent = grantsSent(api);
    expect(sent).toContainEqual({
      groupId: analysts.id,
      datasourceId: source.id,
      scope: { kind: "source" },
      level: "query",
      native: true,
    });
    expect(sent).toContainEqual({
      groupId: analysts.id,
      datasourceId: source.id,
      scope: { kind: "table", tableId: orders },
      level: "view",
    });
    expect(api.callsTo("PUT", /permissions/).at(-1)?.body?.revision).toBe(0);
    expect(api.dataGrants.get(source.id)?.revision).toBe(1);
  });

  it("puts a table back under the source's grant, and discards changes with a way back", async () => {
    const user = userEvent.setup();
    const { api, customers } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await user.click(
      screen.getByRole("button", { name: "Remove Everyone's different access to Customers" }),
    );
    expect(
      screen.queryByRole("combobox", { name: "What Everyone may do on Customers" }),
    ).toBeNull();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(
      await screen.findByRole("combobox", { name: "What Everyone may do on Customers" }),
    ).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("combobox", { name: "What Everyone may do on Customers" }),
      ).toBeNull(),
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    expect(within(review).getByText("Everyone follows the wider grant on Customers.")).toBeTruthy();
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    expect(
      grantsSent(api).some(
        (grant) =>
          grant.scope.kind === "table" &&
          grant.scope.tableId === customers &&
          grant.groupId === EVERYONE_GROUP_ID,
      ),
    ).toBe(false);
  });

  it("limits a table's rows by a person's attribute, and says when another group lifts it", async () => {
    const user = userEvent.setup();
    const { api, support, customers } = warehouse();
    api.addPerson(
      { name: "Lena Kovač", email: "lena@example.com", attributes: { country: "Italy" } },
      ["Support", "Analysts"],
    );
    api.addPerson({ name: "Bo Berg", email: "bo@example.com", attributes: { country: "Sweden" } }, [
      "Support",
    ]);
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });

    // The table's fields are read as any table's are, once its grant shows.
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    expect(within(editor).getByRole("combobox", { name: "Condition" }).textContent).toBe(
      "is the person's",
    );
    // Each choice hands the keyboard to what takes its value: typed, and added by Enter.
    const attribute = within(editor).getByRole("combobox", { name: "Attribute" });
    await waitFor(() => expect(document.activeElement).toBe(attribute));
    // The choice it already has hands it on as another does.
    await choose(user, "Condition", "is the person's");
    await waitFor(() => expect(document.activeElement).toBe(attribute));
    await choose(user, "Condition", "is not the person's");
    await waitFor(() => expect(document.activeElement).toBe(attribute));
    await choose(user, "Condition", "is the person's");
    await waitFor(() => expect(document.activeElement).toBe(attribute));
    await user.keyboard("country{Enter}");

    const phrase = await screen.findByRole("button", {
      name: "Rows of Support on Customers: Country is the person's country",
    });
    expect(phrase).toBeTruthy();
    expect(screen.queryByText(/Changes nothing/)).toBeNull();

    // Analysts see every row of every table; for Lena, also in Analysts, the policy does nothing.
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    expect(
      await screen.findByText(
        "Changes nothing for people also in Analysts: Analysts can build questions on Warehouse.",
      ),
    ).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 2 changes?" });
    const policyChange = within(review).getByText(/^Support sees only some rows of Customers\./);
    expect(policyChange.closest("li")?.textContent).toContain(
      "Changes nothing for people also in Analysts: Analysts can build questions on Warehouse.",
    );
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    expect(grantsSent(api)).toContainEqual({
      groupId: support.id,
      datasourceId: expect.any(String),
      scope: { kind: "table", tableId: customers },
      level: "view",
      rowPolicy: {
        type: "call",
        fn: "=",
        args: [
          { type: "column", name: "country" },
          { type: "attribute", name: "country" },
        ],
      },
    });
  });

  it("gives the keyboard back to a policy's condition when its column has no values to choose from", async () => {
    const user = userEvent.setup();
    const { api, source } = warehouse();
    const country = api.tables
      .get(source.id)
      ?.flatMap((each) => each.fields)
      .find((each) => each.name === "country");
    if (!country) throw new Error("No country");
    country.fingerprint = {
      distinctCount: 0,
      nullShare: 1,
      min: null,
      max: null,
      sampledAt: "2026-12-04T08:00:00.000Z",
    };
    const listed = /^\/api\/v1\/fields\/[^/]+\/values$/;
    api.interrupts.push({
      method: "GET",
      path: listed,
      answer: () => ok({ values: [], truncated: false, timedOut: false, someFailed: false }),
    });
    const values = api.hold("GET", listed);
    openApp("/admin/permissions", api);
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await choose(user, "Column", "Country");
    await choose(user, "Condition", "is one of");
    await waitFor(() =>
      expect(document.activeElement).toBe(within(editor).getByRole("status", { busy: true })),
    );
    values.end();
    await within(editor).findByText("No values to choose from.");
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(editor).getByRole("combobox", { name: "Condition" }),
      ),
    );
  });

  it("keeps a policy's other options when its value is edited", async () => {
    const user = userEvent.setup();
    const { api, support, source } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    held.grants = held.grants.map((grant) =>
      grant.groupId === support.id
        ? {
            ...grant,
            rowPolicy: {
              type: "call",
              fn: "contains",
              args: [
                { type: "column", name: "country" },
                { type: "literal", value: "I" },
              ],
              options: { caseSensitive: true },
            },
          }
        : grant,
    );
    openApp("/admin/permissions", api);
    await user.click(
      await screen.findByRole("button", {
        name: /^Rows of Support on Customers: Country contains I/,
      }),
    );
    const editor = await screen.findByRole("dialog", { name: "Row condition" });
    const value = within(editor).getByRole("textbox", { name: "Value" });
    await user.clear(value);
    await user.type(value, "i");
    await user.click(within(editor).getByRole("button", { name: "Update" }));

    await user.click(await screen.findByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: /^Save 1 change/ });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(1));
    const sent = grantsSent(api).find(
      (grant) => grant.groupId === support.id && grant.rowPolicy !== undefined,
    );
    expect(sent?.rowPolicy).toEqual({
      type: "call",
      fn: "contains",
      args: [
        { type: "column", name: "country" },
        { type: "literal", value: "i" },
      ],
      options: { caseSensitive: true },
    });
  });

  it("says a policy's times on the report's clock, as its editor gives them", async () => {
    const api = new FakePeopleNovi();
    api.changeSettings({ reportTimeZone: "America/New_York" });
    const support = api.group("Support");
    const source = api.addSource("Warehouse", [["customers", "id:integer", "joined:datetime"]]);
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    held.grants = [
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: api.tableId(source.id, "customers") },
        level: "view",
        // 14:30 in UTC, 09:30 in New York.
        rowPolicy: call("<", [col("joined"), lit("2026-03-05T14:30:00.000Z", "datetime")]),
      },
    ];
    openApp("/admin/permissions", api);
    expect(
      await screen.findByRole("button", {
        name: "Rows of Support on Customers: Joined is before March 5, 2026 at 09:30",
      }),
    ).toBeTruthy();
  });

  it("says a policy does nothing at all when Everyone sees every row", async () => {
    const user = userEvent.setup();
    const { api, support, source } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    held.grants = held.grants.map((grant) =>
      grant.groupId === support.id
        ? {
            ...grant,
            rowPolicy: {
              type: "call",
              fn: "=",
              args: [
                { type: "column", name: "country" },
                { type: "literal", value: "Italy" },
              ],
            },
          }
        : grant,
    );
    openApp("/admin/permissions", api);
    expect(
      await screen.findByRole("button", { name: "Rows of Support on Customers: Country is Italy" }),
    ).toBeTruthy();
    await user.click(
      screen.getByRole("button", { name: "Remove Everyone's different access to Customers" }),
    );
    expect(
      await screen.findByText(
        "Changes nothing for Support: Everyone can see saved questions on Warehouse, and everyone in Support is in Everyone.",
      ),
    ).toBeTruthy();
  });

  it("says a row policy limits nothing where Everyone builds on the whole source, and goes to that grant", async () => {
    const user = userEvent.setup();
    const { api, source } = warehouse();
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // Everyone can build questions on Warehouse; Support has no grants of its own yet.
    held.grants = [
      {
        groupId: EVERYONE_GROUP_ID,
        datasourceId: source.id,
        scope: { kind: "source" },
        level: "query",
      },
    ];
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await user.click(
      screen.getByRole("button", { name: "Different access to a table or schema for Support" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Support" });
    await user.click(within(panel).getByRole("combobox", { name: "Schema or table" }));
    await user.click(await screen.findByRole("option", { name: "Customers" }));
    await choose(user, "What Support may do there", "can build questions");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    await user.click(
      await screen.findByRole("button", { name: "Limit the rows of Support on Customers" }),
    );
    const editor = await screen.findByRole("dialog", { name: "Limit rows" });
    await user.click(within(editor).getByRole("combobox", { name: "Column" }));
    await user.click(await screen.findByRole("option", { name: "Country" }));
    await user.type(within(editor).getByRole("combobox", { name: "Attribute" }), "country");
    await user.click(within(editor).getByRole("button", { name: "Limit rows" }));

    const line =
      "Changes nothing for Support: Everyone can build questions on Warehouse, and everyone in Support is in Everyone.";
    // Beside the exception while it stands, before it is saved.
    expect(await screen.findByText(line)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    const change = within(review).getByRole("listitem");
    // It leads with what it does not change, and says no effect it will not have.
    expect(change.textContent?.startsWith(line)).toBe(true);
    expect(change.textContent).not.toContain("sees only some rows");
    expect(change.textContent).not.toContain("Support can build questions on Customers");
    // The act that goes to the grant that makes it so.
    await user.click(within(change).getByRole("button", { name: "Go to Everyone" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Save 1 change?" })).toBeNull(),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("combobox", { name: "What Everyone may do on Warehouse" }),
      ),
    );
  });

  it("keeps changes on top of a save someone else got ahead of", async () => {
    const user = userEvent.setup();
    const { api, analysts, support, source } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");

    // Meanwhile someone else gives Support the whole source.
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    api.dataGrants.set(source.id, {
      revision: held.revision + 1,
      grants: [
        ...held.grants,
        { groupId: support.id, datasourceId: source.id, scope: { kind: "source" }, level: "view" },
      ],
    });

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Save 1 change?" })).getByRole("button", {
        name: "Save changes",
      }),
    );
    const conflict = await screen.findByRole("dialog", {
      name: "Someone else saved these permissions",
    });
    await user.click(
      within(conflict).getByRole("button", { name: "Keep my changes on top of theirs" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByRole("combobox", { name: "What Support may do on Warehouse" }).textContent,
    ).toBe("can see saved questions");
    expect(
      screen.getByRole("combobox", { name: "What Analysts may do on Warehouse" }).textContent,
    ).toBe("can build questions");

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Save 1 change?" })).getByRole("button", {
        name: "Save changes",
      }),
    );
    await waitFor(() => expect(api.callsTo("PUT", /permissions/)).toHaveLength(2));
    expect(api.callsTo("PUT", /permissions/).at(-1)?.body?.revision).toBe(1);
    const sent = grantsSent(api);
    expect(sent).toContainEqual(
      expect.objectContaining({ groupId: support.id, scope: { kind: "source" }, level: "view" }),
    );
    expect(sent).toContainEqual(
      expect.objectContaining({ groupId: analysts.id, scope: { kind: "source" }, level: "query" }),
    );
  });

  /** Analysts build on the warehouse; then someone else lets them see it, the page reads that, and the change is discarded. */
  async function discardedBehindTheirs(user: ReturnType<typeof userEvent.setup>) {
    const { api, analysts, source } = warehouse();
    const { queryClient } = openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Analysts may do on Warehouse", "can build questions");
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    const theirs: DataGrant = {
      groupId: analysts.id,
      datasourceId: source.id,
      scope: { kind: "source" },
      level: "view",
    };
    held.grants = [...held.grants, theirs];
    held.revision += 1;
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(permissionRoutes.data) }));
    await user.click(screen.getByRole("button", { name: "Discard" }));
    const analystsMay = () =>
      screen.getByRole("combobox", { name: "What Analysts may do on Warehouse", hidden: true })
        .textContent;
    await waitFor(() => expect(analystsMay()).toBe("can see saved questions"));
    const save = async () => {
      await user.click(await screen.findByRole("button", { name: "Save changes" }));
      const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
      await user.click(within(review).getByRole("button", { name: "Save changes" }));
    };
    const conflict = () =>
      screen.findByRole("dialog", { name: "Someone else saved these permissions" });
    return {
      theirs,
      saved: () => api.dataGrants.get(source.id)?.grants,
      analystsMay,
      save,
      conflict,
    };
  }

  it("asks about someone else's save when changes discarded are put back over it", async () => {
    const user = userEvent.setup();
    const { theirs, saved, analystsMay, save, conflict } = await discardedBehindTheirs(user);
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(analystsMay()).toBe("can build questions");
    await save();
    const keep = within(await conflict()).getByRole("button", {
      name: "Keep my changes on top of theirs",
    });
    expect(saved()).toContainEqual(theirs);

    // The change is still the person's to make, now that they were asked.
    await user.click(screen.getByRole("radio", { name: "Yours can build questions" }));
    await user.click(keep);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await save();
    await screen.findByText("Saved");
    expect(saved()).toContainEqual({ ...theirs, level: "query" });
  });

  it("offers to put changes back until something else is changed", async () => {
    const user = userEvent.setup();
    const { api, support, customers } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Support may do on Customers", "cannot see anything");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    await screen.findByRole("button", { name: "Undo" });
    await choose(user, "What Support may do on Customers", "can build questions");
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await screen.findByText(/Saved/);
    expect(grantsSent(api)).toContainEqual(
      expect.objectContaining({
        groupId: support.id,
        scope: { kind: "table", tableId: customers },
        level: "query",
      }),
    );
  });

  it("asks before leaving with changes not saved", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Everyone may do on Warehouse", "cannot see anything");
    await user.click(screen.getByRole("link", { name: "Collections" }));
    expect(await screen.findByRole("alertdialog", { name: "Leave without saving?" })).toBeTruthy();
  });

  it("shows the server's refusal of a save in the list of changes", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    api.interrupts.push({
      method: "PUT",
      path: /permissions\/data/,
      answer: () =>
        refuse(400, "invalid-request", "A grant names a table that is not in this data source."),
    });
    openApp("/admin/permissions", api);
    await screen.findByRole("list", { name: "Groups on Warehouse" });
    await choose(user, "What Everyone may do on Warehouse", "can build questions");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 1 change?" });
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    expect(
      await within(review).findByText("A grant names a table that is not in this data source."),
    ).toBeTruthy();
  });
});

describe("collection permissions", () => {
  it("changes the top collection and one under it, and saves them", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const finance = api.group("Finance");
    const reports = "01a24000-0000-7000-8000-00000000d001";
    api.collections.push(collection(reports, "Finance reports"));
    api.content.grants = [
      { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
    ];
    openApp("/admin/permissions/collections", api);

    await screen.findByRole("list", { name: "Groups on collections" });
    expect(
      screen.getByRole("combobox", { name: "What Everyone may do in Our analytics" }).textContent,
    ).toBe("can see");
    await user.click(
      screen.getByRole("button", { name: "Different access to a collection for Finance" }),
    );
    const panel = await screen.findByRole("dialog", { name: "Different access for Finance" });
    await user.click(within(panel).getByRole("button", { name: "Collection" }));
    await pickCollection(user, ["Our analytics", "Finance reports"]);
    await choose(user, "What Finance may do there", "can edit");
    await user.click(within(panel).getByRole("button", { name: "Add" }));
    await choose(user, "What Finance may do in Our analytics", "can see");

    await user.click(screen.getByRole("button", { name: "Save changes" }));
    const review = await screen.findByRole("dialog", { name: "Save 2 changes?" });
    expect(within(review).getByText("Finance can edit Finance reports.")).toBeTruthy();
    expect(within(review).getByText("Finance can see the rest of Our analytics.")).toBeTruthy();
    await user.click(within(review).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(api.content.revision).toBe(1));
    expect(api.content.grants).toContainEqual({
      groupId: finance.id,
      collectionId: reports,
      level: "edit",
    });
  });

  it("shows a collection's grant that gives what it would inherit, marked, and removable", async () => {
    const user = userEvent.setup();
    const api = new FakePeopleNovi();
    const reports = "01a24000-0000-7000-8000-00000000d001";
    api.collections.push(collection(reports, "Finance reports"));
    api.content.grants = [
      { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
      { groupId: EVERYONE_GROUP_ID, collectionId: reports, level: "view" },
    ];
    openApp("/admin/permissions/collections", api);
    const row = (
      await screen.findByRole("combobox", { name: "What Everyone may do in Finance reports" })
    ).closest("li");
    if (!row) throw new Error("No row for Finance reports");
    expect(within(row).getByText("Changes nothing")).toBeTruthy();
    await choose(user, "What Everyone may do in Our analytics", "cannot see");
    expect(within(row).queryByText("Changes nothing")).toBeNull();
    await user.click(
      within(row).getByRole("button", {
        name: "Remove Everyone's different access to Finance reports",
      }),
    );
    expect(
      screen.queryByRole("combobox", { name: "What Everyone may do in Finance reports" }),
    ).toBeNull();
  });
});

describe("what one person may do", () => {
  it("shows each table, its rows, and the groups that give it, reached from a person's page", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    const held = api.dataGrants.get(api.sources[0]?.id ?? "");
    if (!held) throw new Error("No grants");
    held.grants = held.grants.map((grant) =>
      grant.scope.kind === "table" && grant.level === "view"
        ? {
            ...grant,
            rowPolicy: {
              type: "call",
              fn: "=",
              args: [
                { type: "column", name: "country" },
                { type: "attribute", name: "country" },
              ],
            },
          }
        : grant,
    );
    openApp(`/admin/people/${lena.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(await screen.findByRole("menuitem", { name: "What can they do?" }));

    const table = await screen.findByRole("table", {
      name: "What Lena Kovač may do with each table",
    });
    const row = (name: string) =>
      within(table).getByRole("rowheader", { name }).closest("tr")?.textContent;
    expect(row("Orders")).toBe("Orderscan see saved questionsthrough EveryoneAllthrough Everyone");
    expect(row("Customers")).toBe(
      "Customerscan see saved questionsthrough SupportLimitedby Support",
    );
    // The whole source is what SQL needs; the tables above say the rest.
    expect(screen.getByText("Cannot see questions written in SQL on Warehouse.")).toBeTruthy();
    expect(screen.getByText("In Everyone and Support")).toBeTruthy();
    expect(screen.queryByText(/is deactivated/)).toBeNull();
  });

  it("names the group that lets them build apart from the one that lifts its rows", async () => {
    const { api, support, source, customers } = warehouse();
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // Everyone sees every row of customers; Support builds on them, only on its rows.
    held.grants = [
      {
        groupId: EVERYONE_GROUP_ID,
        datasourceId: source.id,
        scope: { kind: "source" },
        level: "view",
      },
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: customers },
        level: "query",
        rowPolicy: {
          type: "call",
          fn: "=",
          args: [
            { type: "column", name: "country" },
            { type: "attribute", name: "country" },
          ],
        },
      },
    ];
    openApp(`/admin/permissions/access?person=${lena.id}&source=${source.id}`, api);
    const table = await screen.findByRole("table", {
      name: "What Lena Kovač may do with each table",
    });
    const row = within(table).getByRole("rowheader", { name: "Customers" }).closest("tr");
    expect(row?.textContent).toBe("Customerscan build questionsthrough SupportAllthrough Everyone");
  });

  it("says where a policy cannot be applied for them, so their runs are refused", async () => {
    const { api, support, source, customers } = warehouse();
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com" }, ["Support"]);
    const held = api.dataGrants.get(source.id);
    if (!held) throw new Error("No grants");
    // Support sees only the customers of the person's account, which for Lena is not a number.
    held.grants = [
      {
        groupId: support.id,
        datasourceId: source.id,
        scope: { kind: "table", tableId: customers },
        level: "view",
        rowPolicy: {
          type: "call",
          fn: "=",
          args: [
            { type: "column", name: "id" },
            { type: "attribute", name: "account" },
          ],
        },
      },
    ];
    const problem =
      'The row policy on Customers compares a number with the attribute "account", whose value is not one. Ask an administrator to correct the attribute.';
    api.policyProblems.set(customers, problem);
    openApp(`/admin/permissions/access?person=${lena.id}&source=${source.id}`, api);
    const table = await screen.findByRole("table", {
      name: "What Lena Kovač may do with each table",
    });
    const row = within(table).getByRole("rowheader", { name: "Customers" }).closest("tr");
    expect(row?.textContent).toBe(
      `Customerscan see saved questionsthrough SupportRefused${problem}`,
    );
  });

  it("leads with a deactivated person's being unable to use what their groups give", async () => {
    const { api, source } = warehouse();
    const pat = api.addPerson({ name: "Pat Admin", email: "pat@example.com", active: false }, [
      "Administrators",
    ]);
    const lena = api.addPerson({ name: "Lena Kovač", email: "lena@example.com", active: false }, [
      "Support",
    ]);
    openApp(`/admin/permissions/access?person=${lena.id}&source=${source.id}`, api);
    const note = await screen.findByRole("note");
    expect(note.textContent).toBe(
      "Lena Kovač is deactivated. This is what their groups give, once reactivated.",
    );
    // It comes before what is listed.
    const table = screen.getByRole("table", { name: "What Lena Kovač may do with each table" });
    expect(note.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    openApp(`/admin/permissions/access?person=${pat.id}&source=${source.id}`, api);
    await waitFor(() =>
      expect(screen.getAllByRole("note").map((each) => each.textContent)).toContain(
        "Pat Admin is deactivated. This is what their groups give, once reactivated.",
      ),
    );
  });

  it("finds a person to explain, by name", async () => {
    const user = userEvent.setup();
    const { api } = warehouse();
    api.addPerson({ name: "Marko Petrović", email: "marko@example.com" }, ["Analysts"]);
    openApp("/admin/permissions/access", api);
    await user.type(await screen.findByRole("searchbox", { name: "Search people" }), "marko");
    await user.click(await screen.findByRole("button", { name: /Marko Petrović/ }));
    expect(
      await screen.findByRole("table", { name: "What Marko Petrović may do with each table" }),
    ).toBeTruthy();
  });
});
