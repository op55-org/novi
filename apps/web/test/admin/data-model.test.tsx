import { type Field, metadataRoutes, tableStateSchema } from "@novi/core";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import {
  rowEstimateText,
  undoFieldChange,
  undoTableChange,
} from "../../src/features/admin/data-model/index.ts";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, refuse, savedSource, table } from "./harness.tsx";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A shop with orders and customers, as sync found it. */
function shop() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), { name: "Shop" });
  const customers = table(
    source.id,
    "customers",
    [
      field("id", { displayName: "ID", primaryKey: true, semanticType: "key" }),
      field("name", {
        displayName: "Name",
        baseType: "string",
        databaseType: "text",
        semanticType: "name",
      }),
    ],
    { schema: "public", displayName: "Customers", rowEstimate: 12_400 },
  );
  const orders = table(
    source.id,
    "orders",
    [
      field("id", { displayName: "ID", primaryKey: true, semanticType: "key" }),
      field("customer_id", { displayName: "Customer ID" }),
      field("status", {
        displayName: "Status",
        baseType: "string",
        databaseType: "text",
        semanticType: "category",
        fingerprint: {
          distinctCount: 3,
          nullShare: 0.02,
          min: null,
          max: null,
          sampledAt: "2026-12-04T08:00:00.000Z",
          sampleRows: 10_000,
          complete: false,
        },
      }),
      field("created_at", {
        displayName: "Created at",
        baseType: "datetime",
        databaseType: "timestamp with time zone",
        temporalStorage: "instant",
        semanticType: "created-at",
      }),
    ],
    {
      schema: "public",
      displayName: "Orders",
      description: "One row per checkout.",
      rowEstimate: 1_234_000_000,
    },
  );
  api.seed(source, [customers, orders]);
  return { api, source, orders, customers };
}

const fieldOf = (api: FakeNovi, sourceId: string, name: string): Field | undefined =>
  api.tables
    .get(sourceId)
    ?.flatMap((each) => each.fields)
    .find((candidate) => candidate.name === name && candidate.displayName !== "ID");

describe("the data model", () => {
  it("lists a source's tables by schema, with their names, descriptions, and row estimates", async () => {
    const { api, source } = shop();
    openApp(`/admin/data-model/${source.id}`, api);
    const list = await screen.findByRole("list", { name: "Tables" });
    const orders = within(list).getByRole("link", { name: /Orders/ });
    expect(orders.textContent).toContain("public.orders");
    expect(orders.textContent).toContain("about 1.2 billion rows");
    expect(orders.textContent).toContain("One row per checkout.");
    expect(screen.getByText("public")).toBeTruthy();
    expect(screen.getByText("Choose a table")).toBeTruthy();
  });

  it("marks a table the last sync could not read, says why, and leaves it to be edited", async () => {
    const user = userEvent.setup();
    const { api, source, orders, customers } = shop();
    const why = "The metadata file is missing: <i>v3.json</i>";
    api.seed(source, [customers, { ...orders, unread: true, unreadReason: why }]);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    const list = await screen.findByRole("list", { name: "Tables" });
    expect(within(list).getByRole("link", { name: /Orders/ }).textContent).toContain("Not read");
    expect(within(list).getByRole("link", { name: /Customers/ }).textContent).not.toContain(
      "Not read",
    );
    expect(await screen.findByText("The last sync could not read this table")).toBeTruthy();
    expect(screen.getByText(why)).toBeTruthy();
    const name = screen.getByRole("textbox", { name: "Display name of the table public.orders" });
    await user.clear(name);
    await user.type(name, "Sales orders{Enter}");
    expect(await screen.findByText("Saved")).toBeTruthy();

    await user.click(within(list).getByRole("link", { name: /Customers/ }));
    await screen.findByRole("textbox", { name: "Display name of the table public.customers" });
    expect(screen.queryByText("The last sync could not read this table")).toBeNull();
  });

  it("edits a table's name in place, marks the edit, and puts it back", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    const name = await screen.findByRole("textbox", {
      name: "Display name of the table public.orders",
    });
    expect(screen.queryByText("Edited")).toBeNull();
    await user.clear(name);
    await user.type(name, "Sales orders{Enter}");
    await waitFor(() => expect(api.callsTo("PATCH", /tables\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /tables\//)[0]?.body).toEqual({
      displayName: "Sales orders",
      expected: tableStateSchema.parse(orders),
    });
    expect(await screen.findByText("Edited")).toBeTruthy();
    expect(await screen.findByText("Saved")).toBeTruthy();
    // The answer changes the table where the page shows it, its row in the list included,
    // and nothing is read again for it.
    const list = screen.getByRole("list", { name: "Tables" });
    expect(within(list).getByRole("link", { name: /^Sales orders/ })).toBeTruthy();
    expect(api.callsTo("GET", /table-list$/)).toHaveLength(1);
    expect(api.callsTo("POST", /tables\/fields$/)).toHaveLength(0);

    await user.click(
      screen.getByRole("button", {
        name: "Put back what sync found for Display name of Sales orders",
      }),
    );
    await waitFor(() => expect(api.callsTo("PATCH", /tables\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /tables\//)[1]?.body).toMatchObject({
      reset: ["displayName"],
      expected: { displayName: "Sales orders", edited: ["displayName"] },
    });
    await waitFor(() => expect(screen.queryByText("Edited")).toBeNull());
    expect((name as HTMLInputElement).value).toBe("Orders");
  });

  it("drops a name typed in place on Escape, and saves nothing as the field is left", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    const name = (await screen.findByRole("textbox", {
      name: "Display name of the field status",
    })) as HTMLInputElement;
    await user.click(name);
    await user.clear(name);
    await user.keyboard("Typo{Escape}");
    expect(name.value).toBe("Status");
    await user.tab();
    const description = screen.getByRole("textbox", { name: "Description of Orders" });
    await user.click(description);
    await user.keyboard(" Kept.{Escape}");
    expect((description as HTMLTextAreaElement).value).toBe("One row per checkout.");
    await new Promise((done) => setTimeout(done, 50));
    expect(api.callsTo("PATCH", /fields\/|tables\//)).toEqual([]);

    // Leaving after typing saves.
    await user.click(name);
    await user.keyboard(" of the order");
    await user.tab();
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toMatchObject({
      displayName: "Status of the order",
    });
  });

  it("changes what a field means, and undoes it from the confirmation", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    await user.click(await screen.findByRole("combobox", { name: "Meaning of Status" }));
    await user.click(await screen.findByRole("option", { name: "Email address" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toMatchObject({ semanticType: "email" });
    expect(fieldOf(api, source.id, "status")?.edited).toEqual(["semanticType"]);

    // It was sync's before, so Undo puts it back to what sync found.
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /fields\//)[1]?.body).toMatchObject({ reset: ["semanticType"] });
    await waitFor(() =>
      expect(
        (screen.getByRole("combobox", { name: "Meaning of Status" }) as HTMLElement).textContent,
      ).toContain("Category"),
    );
  });

  it("keeps what was typed when a save fails, and says why", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    api.fieldFailures.push(refuse(503, "unavailable", "Novi's server is restarting. Try again."));
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    const name = await screen.findByRole("textbox", { name: "Display name of the field status" });
    await user.clear(name);
    await user.type(name, "Order status{Enter}");
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeTruthy();
    expect((name as HTMLInputElement).value).toBe("Order status");
    expect(name.getAttribute("aria-invalid")).toBe("true");

    // Trying again saves it.
    await user.click(name);
    await user.type(name, "{Enter}");
    await waitFor(() =>
      expect(fieldOf(api, source.id, "status")?.displayName).toBe("Order status"),
    );
    await waitFor(() =>
      expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull(),
    );
  });

  it("points a field at another table's key: the table, searched, then its key", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
    await user.click(screen.getByRole("combobox", { name: "What Customer ID points to" }));
    // The tables are searched on the server.
    await user.type(screen.getByRole("combobox", { name: "Search tables" }), "cust");
    await waitFor(() =>
      expect(
        api
          .callsTo("GET", /table-list$/)
          .at(-1)
          ?.query?.get("q"),
      ).toBe("cust"),
    );
    // Customers has one key: choosing the table chooses it.
    await user.click(await screen.findByRole("option", { name: /^Customers/ }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toMatchObject({
      foreignKey: { schema: "public", table: "customers", column: "id" },
      semanticType: "foreign-key",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Key of Customers that Customer ID points to" })
          .textContent,
      ).toContain("ID"),
    );
    expect(screen.getByRole("combobox", { name: "What Customer ID points to" }).textContent).toBe(
      "Customers (public.customers)",
    );
    // The key's table was read by its name, through the page's cache.
    expect(api.callsTo("POST", /tables\/fields$/).map((call) => call.body)).toContainEqual({
      tables: [{ schema: "public", name: "customers" }],
    });
  });

  it("asks which key of a table with several, and says a table with none has none", async () => {
    const user = userEvent.setup();
    const { api, source, orders, customers } = shop();
    const lines = table(
      source.id,
      "order_lines",
      [
        field("order_id", { displayName: "Order", primaryKey: true }),
        field("line", { displayName: "Line", primaryKey: true }),
      ],
      { schema: "public", displayName: "Order lines" },
    );
    const notes = table(
      source.id,
      "notes",
      [field("text", { displayName: "Text", baseType: "string", databaseType: "text" })],
      {
        schema: "public",
        displayName: "Notes",
      },
    );
    api.seed(source, [customers, orders, lines, notes]);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
    const points = () => screen.getByRole("combobox", { name: "What Customer ID points to" });

    await user.click(points());
    await user.click(await screen.findByRole("option", { name: /^Notes/ }));
    expect(await screen.findByText("No column in Notes matches exactly.")).toBeTruthy();

    await user.click(points());
    await user.click(await screen.findByRole("option", { name: /^Order lines/ }));
    const key = await screen.findByRole("combobox", {
      name: "Key of Order lines that Customer ID points to",
    });
    expect(key.textContent).toContain("Choose its key");
    expect(api.callsTo("PATCH", /fields\//)).toHaveLength(0);
    await user.click(key);
    await user.click(await screen.findByRole("option", { name: "Line" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toMatchObject({
      foreignKey: { schema: "public", table: "order_lines", column: "line" },
      semanticType: "foreign-key",
    });
  });

  it("offers only a key that holds the field's kind of value, and says when a table has none", async () => {
    const user = userEvent.setup();
    const { api, source, orders, customers } = shop();
    const codes = table(
      source.id,
      "codes",
      [
        field("number", { displayName: "Number", primaryKey: true }),
        field("code", {
          displayName: "Code",
          primaryKey: true,
          baseType: "string",
          databaseType: "text",
        }),
      ],
      { schema: "public", displayName: "Codes" },
    );
    customers.fields = customers.fields.filter((f) => f.primaryKey);
    api.seed(source, [customers, orders, codes]);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Status" }));
    const points = () => screen.getByRole("combobox", { name: "What Status points to" });

    // Every active column of Customers holds a number.
    await user.click(points());
    await user.click(await screen.findByRole("option", { name: /^Customers/ }));
    expect(await screen.findByText("No column in Customers matches exactly.")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: /^Key of Customers/ })).toBeNull();
    expect(api.callsTo("PATCH", /fields\//)).toHaveLength(0);

    // Of Codes' two keys one holds text: it is the only one to choose, so it is chosen.
    await user.click(points());
    await user.click(await screen.findByRole("option", { name: /^Codes/ }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toMatchObject({
      foreignKey: { schema: "public", table: "codes", column: "code" },
      semanticType: "foreign-key",
    });
    expect(fieldOf(api, source.id, "status")?.foreignKey).toMatchObject({ column: "code" });
  });

  it("refuses a key the server would refuse", async () => {
    const { api, source, orders } = shop();
    const status = orders.fields.find((each) => each.name === "status");
    const send = async (foreignKey: { schema: string | null; table: string; column: string }) => {
      const response = await api.fetch(`http://novi.test/api/v1/fields/${status?.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected: status, foreignKey }),
      });
      return { status: response.status, body: await response.json() };
    };
    expect(await send({ schema: "public", table: "customers", column: "id" })).toEqual({
      status: 400,
      body: {
        error: {
          code: "invalid-request",
          message:
            "Status cannot refer to Customers · ID. Their stored values cannot be matched exactly. Choose another column.",
        },
      },
    });
    expect(await send({ schema: "public", table: "customers", column: "gone" })).toMatchObject({
      status: 400,
      body: {
        error: {
          message: "Status cannot refer to customers → gone. Choose a column this data source has.",
        },
      },
    });
    expect(fieldOf(api, source.id, "status")?.foreignKey).toBeNull();
  });

  it("shows what a sample showed as a sample", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Status" }));
    expect(screen.getByText(/^10,000 rows sampled /)).toBeTruthy();
    expect(screen.getByText("Different values").nextSibling?.textContent).toBe("3");
    expect(screen.getByText("Missing").nextSibling?.textContent).toBe("2%");
    // How a time column stores its times, each kind with an example.
    await user.click(screen.getByRole("button", { name: "More about Created at" }));
    expect(
      screen.getByRole("combobox", { name: "How Created at stores times" }).textContent,
    ).toContain("A moment, with its time zone");
  });

  it("says that hiding does not restrict access when a field is hidden, and only then", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    expect(screen.queryByText("Hiding does not restrict access.")).toBeNull();
    await user.click(await screen.findByRole("combobox", { name: "Where Status is shown" }));
    await user.click(await screen.findByRole("option", { name: /^Only in details/ }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(await screen.findByText("Saved")).toBeTruthy();
    expect(screen.queryByText("Hiding does not restrict access.")).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Where Status is shown" }));
    await user.click(await screen.findByRole("option", { name: "Hidden" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /fields\//)[1]?.body).toMatchObject({ visibility: "hidden" });
    expect(await screen.findByText("Hiding does not restrict access.")).toBeTruthy();
  });

  it("keeps thousands of tables usable: reads them a part at a time, draws those in view, and searches on the server", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), { name: "Warehouse" });
    const many = Array.from({ length: 5000 }, (_, index) =>
      table(source.id, `events_${String(index).padStart(4, "0")}`, [field("id")], {
        schema: index < 2500 ? "mart" : "raw",
        displayName: `Events ${index}`,
      }),
    );
    api.seed(source, many);
    openApp(`/admin/data-model/${source.id}`, api);

    const list = await screen.findByRole("list", { name: "Tables" });
    const drawn = within(list).getAllByRole("link");
    expect(drawn.length).toBeGreaterThan(5);
    expect(drawn.length).toBeLessThan(60);
    // How many there are is not known from the rows while more remain; the source says.
    expect(drawn[0]?.closest("li")?.getAttribute("aria-setsize")).toBe("-1");
    expect(screen.getByText("5,000 tables")).toBeTruthy();
    const parts = () =>
      api.callsTo("GET", /table-list$/).map((call) => call.query?.get("cursor") ?? null);
    expect(parts()).toEqual([null]);

    // The end of what is read: the next part.
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(parts()).toEqual([null, expect.stringMatching(/@at-100$/)]));

    await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "events 4321");
    expect(await screen.findByText("1 table matches")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Tables" })).getAllByRole("link")).toHaveLength(
      1,
    );
    expect(
      api
        .callsTo("GET", /table-list$/)
        .at(-1)
        ?.query?.get("q"),
    ).toBe("events 4321");
  });

  it("opens a table from a link by its id, and says when the link names none of the source's", async () => {
    const { api, source, orders } = shop();
    const other = savedSource(engine("sqlite"), { name: "Files" });
    const elsewhere = table(other.id, "notes", [field("id")], { displayName: "Notes" });
    api.seed(other, [elsewhere]);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    expect(
      await screen.findByRole("textbox", { name: "Display name of the table public.orders" }),
    ).toBeTruthy();
    expect(api.callsTo("GET", /^\/api\/v1\/tables\//).map((call) => call.path)).toEqual([
      `/api/v1/tables/${orders.id}`,
    ]);
    cleanup();

    openApp(`/admin/data-model/${source.id}/0193a000-0000-7000-8000-00000000dead`, api);
    expect(await screen.findByText("This table is not here")).toBeTruthy();
    // A table of another source is not this source's.
    cleanup();
    openApp(`/admin/data-model/${source.id}/${elsewhere.id}`, api);
    expect(await screen.findByText("This table is not here")).toBeTruthy();
  });

  it("says a source has no tables yet when its first part holds none", async () => {
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { name: "Empty" });
    api.seed(source, []);
    openApp(`/admin/data-model/${source.id}`, api);
    expect(await screen.findByText("No tables yet")).toBeTruthy();
  });

  it("moves between tables with the arrow keys, Home, and End, one Tab stop for the list", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("sqlite"), { name: "Files" });
    const tables = Array.from({ length: 300 }, (_, index) =>
      table(source.id, `t${String(index).padStart(3, "0")}`, [field("id")], {
        displayName: `Table ${index}`,
      }),
    );
    api.seed(source, tables);
    openApp(`/admin/data-model/${source.id}`, api);

    const list = await screen.findByRole("list", { name: "Tables" });
    const first = within(list).getByRole("link", { name: /^Table 0\b/ });
    expect(first.getAttribute("tabindex")).toBe("0");
    expect(
      within(list)
        .getByRole("link", { name: /^Table 1\b/ })
        .getAttribute("tabindex"),
    ).toBe("-1");
    first.focus();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement?.textContent).toContain("Table 1");
    // End goes to the last table read; once the next part is read, End goes on to its last.
    await user.keyboard("{End}");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Table 99"));
    await user.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() =>
      expect(api.callsTo("GET", /table-list$/).map((call) => call.query?.get("cursor"))).toEqual([
        null,
        expect.stringMatching(/@at-100$/),
      ]),
    );
    await waitFor(() =>
      expect(
        within(list).getAllByRole("link")[0]?.closest("li")?.getAttribute("aria-setsize"),
      ).toBe("-1"),
    );
    within(list).getAllByRole("link")[0]?.focus();
    await user.keyboard("{End}");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Table 199"));
    await user.keyboard("{Home}");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Table 0"));
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("textbox", { name: "Display name of the table t000" }),
    ).toBeTruthy();
  });
});

describe("a table's main time", () => {
  /** The shop, its orders kept by `created_at`, with another time and a hidden one beside it. */
  function kept() {
    const made = shop();
    const time = {
      baseType: "datetime",
      databaseType: "timestamp",
      temporalStorage: "local",
    } as const;
    const orders = table(
      made.source.id,
      "orders",
      [
        ...made.orders.fields,
        field("shipped_at", { displayName: "Shipped at", ...time }),
        field("audited_at", { displayName: "Audited at", ...time, visibility: "hidden" }),
      ],
      { schema: "public", displayName: "Orders", mainTime: "created_at" },
    );
    made.api.seed(made.source, [made.customers, orders]);
    return { ...made, orders };
  }
  const control = () => screen.findByRole("combobox", { name: "Main time of Orders" });
  const patches = (api: FakeNovi) => api.callsTo("PATCH", /tables\//).map((call) => call.body);
  const saved = (api: FakeNovi, sourceId: string) =>
    api.tables.get(sourceId)?.find((each) => each.name === "orders");

  it("offers the fields that hold times and none, saves a choice, and puts back what sync found", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = kept();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    expect((await control()).textContent).toContain("Created at");
    await user.click(await control());
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "From the database",
      "None",
      "Created at",
      "Shipped at",
    ]);
    // Which of them is chosen now: what sync finds, whatever that is.
    expect(
      screen.getByRole("option", { name: "From the database" }).getAttribute("aria-selected"),
    ).toBe("true");
    await user.click(screen.getByRole("option", { name: "Shipped at" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    expect(patches(api)[0]).toEqual({
      mainTime: "shipped_at",
      expected: tableStateSchema.parse(orders),
    });
    expect(await screen.findByText("Edited")).toBeTruthy();
    expect((await control()).textContent).toContain("Shipped at");

    await user.click(
      screen.getByRole("button", { name: "Put back what sync found for Main time of Orders" }),
    );
    await waitFor(() => expect(saved(api, source.id)?.mainTime).toBe("created_at"));
    await waitFor(() => expect(screen.queryByText("Edited")).toBeNull());
    expect((await control()).textContent).toContain("Created at");
  });

  it("keeps none as an administrator's choice", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = kept();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await control());
    await user.click(screen.getByRole("option", { name: "None" }));
    await waitFor(() => expect(saved(api, source.id)?.edited).toEqual(["mainTime"]));
    expect(saved(api, source.id)?.mainTime).toBeNull();
    expect(patches(api)[0]).toMatchObject({ mainTime: null });
  });

  it.each([
    { what: "none where sync found none", found: null, choice: "None" },
    { what: "the field sync found", found: "created_at", choice: "Created at" },
  ])(
    "keeps $what as an administrator's choice, until they follow the database again",
    async ({ found, choice }) => {
      const user = userEvent.setup();
      const { api, source, orders } = kept();
      api.changeTableElsewhere(orders.id, { mainTime: found });
      const read = saved(api, source.id);
      if (!read) throw new Error("There is no orders table.");
      api.seed(source, [{ ...read, edited: [] }]);
      openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
      expect((await control()).textContent).toBe(choice);
      await user.click(await control());
      await user.click(screen.getByRole("option", { name: choice }));
      await waitFor(() => expect(patches(api)).toHaveLength(1));
      expect(patches(api)[0]).toMatchObject({ mainTime: found });
      await waitFor(() => expect(saved(api, source.id)?.edited).toEqual(["mainTime"]));
      expect(await screen.findByText("Edited")).toBeTruthy();
      expect((await control()).textContent).toBe(choice);

      await user.click(await control());
      expect(screen.getByRole("option", { name: choice }).getAttribute("aria-selected")).toBe(
        "true",
      );
      await user.click(screen.getByRole("option", { name: "From the database" }));
      await waitFor(() => expect(saved(api, source.id)?.edited).toEqual([]));
      expect(patches(api)[1]).toMatchObject({ reset: ["mainTime"] });
      await waitFor(() => expect(screen.queryByText("Edited")).toBeNull());
    },
  );

  it("is not there for a table whose fields hold no times", async () => {
    const { api, source, customers } = kept();
    openApp(`/admin/data-model/${source.id}/${customers.id}`, api);
    await screen.findByRole("textbox", { name: "Display name of the table public.customers" });
    expect(screen.queryByRole("combobox", { name: /^Main time/ })).toBeNull();
  });

  it("shows what someone else saved before saving over it", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = kept();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await control();
    api.changeTableElsewhere(orders.id, { mainTime: null });

    await user.click(await control());
    await user.click(screen.getByRole("option", { name: "Shipped at" }));
    const refused = await screen.findByText(/This table changed\./);
    expect(refused.textContent).toContain("Saved now — No main time");
    // What was chosen stays, and nothing is saved over the other change until it is asked for.
    expect((await control()).textContent).toContain("Shipped at");
    expect(saved(api, source.id)?.mainTime).toBeNull();

    await user.click(screen.getByRole("button", { name: "Save my change" }));
    await waitFor(() => expect(saved(api, source.id)?.mainTime).toBe("shipped_at"));
    expect(patches(api)[1]).toMatchObject({ expected: { mainTime: null, edited: ["mainTime"] } });
    await waitFor(() => expect(screen.queryByText(/This table changed\./)).toBeNull());
  });

  it("saves one change of a table at a time, the next from what the first saved", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = kept();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await control();
    const held = api.wire.hold("PATCH", /tables\//);
    await user.click(await control());
    await user.click(screen.getByRole("option", { name: "Shipped at" }));
    await user.click(screen.getByRole("switch", { name: "People see this table" }));
    await waitFor(() => expect(patches(api)).toHaveLength(1));
    held.end();
    await waitFor(() => expect(patches(api)).toHaveLength(2));
    expect(patches(api)[1]).toMatchObject({
      visible: false,
      expected: { mainTime: "shipped_at", edited: ["mainTime"], visible: true },
    });
    await waitFor(() => expect(saved(api, source.id)?.visible).toBe(false));
    expect(saved(api, source.id)?.mainTime).toBe("shipped_at");
    expect(screen.queryByText(/This table changed\./)).toBeNull();
  });

  it("keeps a choice that failed to save, and says why", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = kept();
    api.wire.interrupt("PATCH", /tables\//, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await control());
    await user.click(screen.getByRole("option", { name: "Shipped at" }));
    expect(await screen.findByText(/Novi's server is restarting/)).toBeTruthy();
    expect((await control()).textContent).toContain("Shipped at");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(saved(api, source.id)?.mainTime).toBe("shipped_at"));
  });
});

describe("undoing an edit", () => {
  const sample = field("status", {
    displayName: "Status",
    edited: ["visibility"],
    visibility: "details",
  });

  it("sends back an administrator's earlier value", () => {
    expect(undoFieldChange(sample, { visibility: "hidden" })).toEqual({ visibility: "details" });
  });

  it("puts back what sync found when the value was sync's", () => {
    expect(undoFieldChange(sample, { displayName: "State" })).toEqual({ reset: ["displayName"] });
    expect(
      undoFieldChange(sample, {
        foreignKey: { schema: null, table: "t", column: "id" },
        semanticType: "foreign-key",
      }),
    ).toEqual({ reset: ["semanticType", "foreignKey"] });
  });

  it("restores an edit that was put back", () => {
    const orders = table(sampleSourceId, "orders", [], {
      displayName: "Sales",
      edited: ["displayName"],
    });
    expect(undoTableChange(orders, { reset: ["displayName"] })).toEqual({ displayName: "Sales" });
  });

  it("restores an administrator's choice of no main time, and what sync found otherwise", () => {
    const none = table(sampleSourceId, "events", [], { mainTime: null, edited: ["mainTime"] });
    expect(undoTableChange(none, { mainTime: "at" })).toEqual({ mainTime: null });
    const synced = table(sampleSourceId, "events", [], { mainTime: "at" });
    expect(undoTableChange(synced, { mainTime: null })).toEqual({ reset: ["mainTime"] });
  });
});

const sampleSourceId = "01a24000-0000-7000-8000-00000000abcd";

describe("row estimates", () => {
  it("are said roughly, never as an exact count", () => {
    expect(rowEstimateText(null)).toBeNull();
    expect(rowEstimateText(1)).toBe("about 1 row");
    expect(rowEstimateText(412)).toBe("about 412 rows");
    expect(rowEstimateText(12_400)).toBe("about 12 thousand rows");
    expect(rowEstimateText(1_234_567_890)).toBe("about 1.2 billion rows");
  });
});

it("withdraws the last search before Enter and separates a failed key search from clearing or no matches", async () => {
  const user = userEvent.setup();
  const { api, source, orders } = shop();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  const search = await screen.findByRole("searchbox", { name: "Search tables" });
  await user.type(search, "orders{Enter}");
  expect(
    screen.getByRole("textbox", { name: "Display name of the table public.orders" }),
  ).toBeTruthy();
  await screen.findByText("1 table matches");
  await user.clear(search);
  expect(document.activeElement).toBe(search);
  await screen.findByRole("link", { name: /^Customers/ });
  expect(document.activeElement).toBe(search);
  await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
  await user.click(screen.getByRole("combobox", { name: "What Customer ID points to" }));
  const box = screen.getByRole("combobox", { name: "Search tables" });
  await screen.findByRole("option", { name: /^Customers/ });
  api.wire.interrupt("GET", /table-list$/, () => refuse(503, "unavailable", "Try later."));
  await user.type(box, "customers{Enter}");
  const retry = await screen.findByRole("button", { name: "Retry" });
  expect(screen.queryByRole("option")).toBeNull();
  await user.click(retry);
  await screen.findByRole("option", { name: /^Customers/ });
  await user.type(box, "zzz");
  expect(await screen.findByText("No table matches.")).toBeTruthy();
  expect(screen.queryByRole("option")).toBeNull();
  expect(api.callsTo("PATCH", /fields\//)).toHaveLength(0);
});

describe.each(["model", "foreign key"])("a change while the %s list is open", (mode) => {
  it.each(["revoke", "hide", "sync", "delete"])(
    "reconciles its tables after %s",
    async (change) => {
      const user = userEvent.setup();
      const { api, source, customers, orders } = shop();
      const { queryClient } = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
      await screen.findByRole("link", { name: /^Customers/ });
      if (mode === "foreign key") {
        await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
        await user.click(screen.getByRole("combobox", { name: "What Customer ID points to" }));
        await screen.findByRole("option", { name: /^Customers/ });
      }
      if (change === "delete") api.sources.delete(source.id);
      if (change === "revoke") customers.access = { level: "none", rowsLimited: false };
      if (change === "hide") customers.visible = false;
      if (change === "sync") customers.active = false;
      await act(() =>
        queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.tableList) }),
      );
      await waitFor(() =>
        expect(
          !!screen.queryByRole(mode === "model" ? "link" : "option", { name: /^Customers/ }),
        ).toBe(change === "hide"),
      );
    },
  );
});

it.each(["model", "foreign key"])(
  "retries one failed cursor in the %s list and reads past consecutive empty parts",
  async (mode) => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    api.tableParts = [1, 0, 0];
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("link", { name: /^Customers/ });
    if (mode === "foreign key") {
      await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
      await user.click(screen.getByRole("combobox", { name: "What Customer ID points to" }));
      await screen.findByRole("option", { name: /^Customers/ });
    }
    const area =
      mode === "model"
        ? screen
        : within(screen.getByRole("listbox", { name: "What Customer ID points to" }));
    const row = mode === "model" ? "link" : "option";
    const requests = () =>
      api.callsTo("GET", /table-list$/).map((call) => call.query?.get("cursor"));
    const count = mode === "model" ? 1 : 2;
    expect(requests()).toHaveLength(count);
    api.wire.interrupt("GET", /table-list$/, () => refuse(503, "unavailable", "Try later."));
    await user.click(area.getByRole("button", { name: "Show more" }));
    const retry = await area.findByRole("button", { name: "Retry" });
    expect(area.getByRole(row, { name: /^Customers/ })).toBeTruthy();
    expect(requests()).toHaveLength(count + 1);
    await user.click(retry);
    await area.findByRole(row, { name: /^Orders/ });
    expect(requests()).toHaveLength(count + 4);
    expect(requests()[count + 1]).toEqual(requests()[count]);
  },
);

it("retries a failed first part without reloading the source", async () => {
  const { api, source } = shop();
  const user = userEvent.setup();
  api.wire.interrupt("GET", /table-list$/, () => refuse(503, "unavailable", "Try later."));
  openApp(`/admin/data-model/${source.id}`, api);
  const retry = await screen.findByRole("button", { name: "Retry" });
  const before = api.wire.calls.length;
  await user.click(retry);
  await screen.findByRole("link", { name: /^Customers/ });
  expect(api.wire.calls.slice(before).map((call) => call.path)).toEqual([
    `/api/v1/datasources/${source.id}/table-list`,
  ]);
});
it("keeps the table open when its foreign key list refuses access", async () => {
  const { api, source, orders } = shop();
  const user = userEvent.setup();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  const expand = await screen.findByRole("button", { name: "More about Customer ID" });
  await screen.findByRole("link", { name: /^Customers/ });
  api.wire.failWhile("GET", /table-list$/, () =>
    refuse(403, "forbidden", "The choices are restricted."),
  );
  await user.click(expand);
  await user.click(await screen.findByRole("combobox", { name: "What Customer ID points to" }));
  await within(screen.getByRole("listbox", { name: "What Customer ID points to" })).findByText(
    "The choices are restricted.",
  );
  expect(screen.queryByText("This table is not here")).toBeNull();
  expect(
    screen.getByRole("textbox", { name: "Display name of the table public.orders" }),
  ).toBeTruthy();
});

it.each(["retyped", "missing column", "missing table", "declared"] as const)(
  "shows both ends of a %s key and lets an administrator clear it",
  async (reason) => {
    const { api, source, customers, orders } = shop();
    const reference = orders.fields.find((f) => f.name === "customer_id");
    if (!reference) throw Error();
    reference.foreignKey = {
      schema: "public",
      table: "customers",
      column: "id",
      declaredBy: reason === "declared" ? "database" : "admin",
    };
    if (reason !== "declared") reference.edited = ["foreignKey"];
    customers.fields =
      reason === "missing column"
        ? []
        : [field("id", { displayName: "ID", baseType: "float", databaseType: "double precision" })];
    api.seed(source, reason === "missing table" ? [orders] : [orders, customers]);
    const user = userEvent.setup();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
    await screen.findAllByText("Links to fix (1)");
    await screen.findByText("Check link");
    const notice = await screen.findByText(/Customer ID.*customers.*id.*(exactly|missing)/i);
    expect(notice.textContent).toMatch(
      reason === "missing table"
        ? /table.*missing/i
        : reason === "missing column"
          ? /column.*missing/i
          : /exactly/,
    );
    expect(screen.queryByText(/has no key to point to/)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear link" }));
    await waitFor(() => expect(fieldOf(api, source.id, "customer_id")?.foreignKey).toBeNull());
    await waitFor(() => expect(screen.queryByText("Check link")).toBeNull());
  },
);

it("does not offer or save a UUID key for ordinary text", async () => {
  const { api, source, customers, orders } = shop();
  customers.fields = [field("id", { primaryKey: true, baseType: "string", databaseType: "uuid" })];
  api.seed(source, [orders, customers]);
  const user = userEvent.setup();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  await user.click(await screen.findByRole("button", { name: "More about Status" }));
  await user.click(screen.getByRole("combobox", { name: "What Status points to" }));
  await user.click(await screen.findByRole("option", { name: /^Customers/ }));
  await screen.findByText(/No column in Customers matches exactly/);
  expect(api.callsTo("PATCH", /fields\//)).toHaveLength(0);
  const status = orders.fields.find((f) => f.name === "status");
  const response = await api.fetch(`http://novi.test/api/v1/fields/${status?.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      expected: status,
      foreignKey: { schema: "public", table: "customers", column: "id" },
    }),
  });
  expect(response.status).toBe(400);
});

it("repoints a broken declared key to the remaining exact column", async () => {
  const { api, source, customers, orders } = shop();
  const reference = orders.fields.find((f) => f.name === "customer_id");
  if (!reference) throw Error();
  reference.foreignKey = {
    schema: "public",
    table: "customers",
    column: "id",
    declaredBy: "database",
  };
  customers.fields = [
    field("id", { primaryKey: true, baseType: "float", databaseType: "double precision" }),
    field("code", { primaryKey: true, displayName: "Account number" }),
  ];
  api.seed(source, [orders, customers]);
  const user = userEvent.setup();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
  await screen.findByText(/stored values cannot be matched exactly/);
  await user.click(
    await screen.findByRole("combobox", { name: "Key of Customers that Customer ID points to" }),
  );
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
    "Account number",
  ]);
  await user.click(screen.getByRole("option", { name: "Account number" }));
  await waitFor(() =>
    expect(fieldOf(api, source.id, "customer_id")?.foreignKey).toMatchObject({
      table: "customers",
      column: "code",
      declaredBy: "admin",
    }),
  );
  await waitFor(() => expect(screen.queryByText("Check link")).toBeNull());
});

it("offers a compatible text column beside an incompatible primary key", async () => {
  const { api, source, orders } = shop();
  const user = userEvent.setup();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  await user.click(await screen.findByRole("button", { name: "More about Status" }));
  await user.click(screen.getByRole("combobox", { name: "What Status points to" }));
  await user.click(await screen.findByRole("option", { name: /^Customers/ }));
  await waitFor(() => expect(fieldOf(api, source.id, "status")?.foreignKey?.column).toBe("name"));
});

it("keeps the open table's link warnings when the list is filtered and refuses a stale clear", async () => {
  const { api, source, orders, customers } = shop();
  const ref = orders.fields.find((f) => f.name === "customer_id");
  if (!ref) throw Error();
  ref.foreignKey = { schema: "public", table: "customers", column: "gone", declaredBy: "admin" };
  ref.edited = ["foreignKey"];
  api.seed(source, [orders, customers]);
  const user = userEvent.setup();
  openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  const toggle = await screen.findByRole("button", { name: "More about Customer ID" });
  await screen.findByText("Check link");
  await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "customers");
  await waitFor(() => expect(screen.queryByRole("link", { name: /^Orders/ })).toBeNull());
  await screen.findByRole("link", { name: /^Customers/ });
  expect.soft(screen.queryByText("Check link")).toBeTruthy();
  expect.soft(screen.queryByText("Links to fix (1)")).toBeTruthy();
  await user.click(toggle);
  const clear = await screen.findByRole("button", { name: "Clear link" });
  ref.foreignKey = { ...ref.foreignKey, column: "id" };
  await user.click(clear);
  await screen.findByText(/This field changed/);
  expect(screen.getByRole("alert").textContent).toContain("public.customers → id");
  expect(fieldOf(api, source.id, "customer_id")?.foreignKey?.column).toBe("id");
  expect(
    screen.getByRole("combobox", { name: "What Customer ID points to" }).textContent,
  ).toContain("Nothing");
  await user.click(screen.getByRole("button", { name: "Keep what was saved" }));
  await waitFor(() =>
    expect(
      screen.getByRole("combobox", { name: "What Customer ID points to" }).textContent,
    ).toContain("Customers"),
  );
});
