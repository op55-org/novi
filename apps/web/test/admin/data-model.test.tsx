import type { Field } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(api.callsTo("PATCH", /tables\//)[0]?.body).toEqual({ displayName: "Sales orders" });
    expect(await screen.findByText("Edited")).toBeTruthy();
    expect(await screen.findByText("Saved")).toBeTruthy();

    await user.click(
      screen.getByRole("button", {
        name: "Put back what sync found for Display name of Sales orders",
      }),
    );
    await waitFor(() => expect(api.callsTo("PATCH", /tables\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /tables\//)[1]?.body).toEqual({ reset: ["displayName"] });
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
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toEqual({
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
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toEqual({ semanticType: "email" });
    expect(fieldOf(api, source.id, "status")?.edited).toEqual(["semanticType"]);

    // It was sync's before, so Undo puts it back to what sync found.
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(2));
    expect(api.callsTo("PATCH", /fields\//)[1]?.body).toEqual({ reset: ["semanticType"] });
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

  it("points a field at another table's key", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    await user.click(await screen.findByRole("button", { name: "More about Customer ID" }));
    await user.click(screen.getByRole("combobox", { name: "What Customer ID points to" }));
    await user.click(await screen.findByRole("option", { name: "Customers → ID" }));
    await waitFor(() => expect(api.callsTo("PATCH", /fields\//)).toHaveLength(1));
    expect(api.callsTo("PATCH", /fields\//)[0]?.body).toEqual({
      foreignKey: { schema: "public", table: "customers", column: "id" },
      semanticType: "foreign-key",
    });
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "What Customer ID points to" }).textContent,
      ).toContain("Customers → ID"),
    );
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
    expect(api.callsTo("PATCH", /fields\//)[1]?.body).toEqual({ visibility: "hidden" });
    expect(await screen.findByText("Hiding does not restrict access.")).toBeTruthy();
  });

  it("keeps thousands of tables usable: draws only those in view, and searches them all", async () => {
    const user = userEvent.setup();
    const api = new FakeNovi();
    const source = savedSource(engine("postgres"), { name: "Warehouse" });
    const many = Array.from({ length: 5000 }, (_, index) =>
      table(source.id, `events_${String(index).padStart(4, "0")}`, [field("id")], {
        schema: index < 2500 ? "raw" : "mart",
        displayName: `Events ${index}`,
      }),
    );
    api.seed(source, many);
    openApp(`/admin/data-model/${source.id}`, api);

    const list = await screen.findByRole("list", { name: "Tables" });
    const drawn = within(list).getAllByRole("link");
    expect(drawn.length).toBeGreaterThan(5);
    expect(drawn.length).toBeLessThan(60);
    // Each drawn row says where it is among them all.
    expect(drawn[0]?.closest("li")?.getAttribute("aria-setsize")).toBe("5000");
    expect(screen.getByText("5,000 tables")).toBeTruthy();

    await user.type(screen.getByRole("searchbox", { name: "Search tables" }), "events 4321");
    expect(await screen.findByText("1 of 5,000 tables matches")).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Tables" })).getAllByRole("link")).toHaveLength(
      1,
    );
    // The search is answered in the browser: no request per keystroke.
    expect(api.callsTo("GET", /tables$/)).toHaveLength(1);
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
    await user.keyboard("{End}");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Table 299"));
    await user.keyboard("{Home}");
    await waitFor(() => expect(document.activeElement?.textContent).toContain("Table 0"));
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("textbox", { name: "Display name of the table t000" }),
    ).toBeTruthy();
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
