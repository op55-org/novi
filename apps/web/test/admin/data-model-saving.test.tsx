import { type Field, metadataRoutes } from "@novi/core";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/api/index.ts";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, refuse, savedSource, table } from "./harness.tsx";

/**
 * Saves of the data model: one at a time for each table or field, in
 * order; each answer changes only what it saved; a failed change, and its
 * Retry, stay until it is saved or given up, whatever rows close or which
 * table is shown; and leaving with one asks first.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

function shop() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), { name: "Shop" });
  const orders = table(
    source.id,
    "orders",
    [
      field("id", { displayName: "ID", primaryKey: true, semanticType: "key" }),
      field("status", {
        displayName: "Status",
        baseType: "string",
        databaseType: "text",
        semanticType: "category",
      }),
    ],
    { schema: "public", displayName: "Orders" },
  );
  const customers = table(source.id, "customers", [field("id", { displayName: "ID" })], {
    schema: "public",
    displayName: "Customers",
  });
  api.seed(source, [orders, customers]);
  return { api, source, orders, customers };
}

const fieldOf = (api: FakeNovi, sourceId: string, name: string): Field | undefined =>
  api.tables
    .get(sourceId)
    ?.flatMap((each) => each.fields)
    .find((candidate) => candidate.name === name);

const fieldPatches = (api: FakeNovi) => api.callsTo("PATCH", /^\/api\/v1\/fields\//);

const meaning = () => screen.getByRole("combobox", { name: "Meaning of Status" });
const shown = () => screen.getByRole("combobox", { name: "Where Status is shown" });

async function chooseMeaning(user: ReturnType<typeof userEvent.setup>, option: string) {
  await user.click(meaning());
  await user.click(await screen.findByRole("option", { name: option }));
}

async function chooseShown(user: ReturnType<typeof userEvent.setup>, option: RegExp | string) {
  await user.click(shown());
  await user.click(await screen.findByRole("option", { name: option }));
}

describe("saves of one field", () => {
  it("go one at a time, in order, and each answer changes only what it saved", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    const held = api.wire.hold("PATCH", /^\/api\/v1\/fields\//);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });

    await chooseMeaning(user, "Email address");
    await chooseShown(user, "Hidden");
    await waitFor(() => expect(held.count()).toBe(1));
    // The second waits for the first.
    expect(fieldPatches(api).map((call) => call.body)).toMatchObject([{ semanticType: "email" }]);
    expect(meaning().textContent).toContain("Email address");
    expect(shown().textContent).toContain("Hidden");

    held.release();
    await waitFor(() => expect(held.count()).toBe(1));
    expect(fieldPatches(api).map((call) => call.body)).toMatchObject([
      { semanticType: "email" },
      { visibility: "hidden" },
    ]);
    held.end();
    // Both are saved, and one confirmation shows: the later one took the earlier one's place.
    await waitFor(() => expect(fieldOf(api, source.id, "status")?.visibility).toBe("hidden"));
    expect(fieldOf(api, source.id, "status")?.semanticType).toBe("email");
    await waitFor(() => expect(screen.queryByText("Saving")).toBeNull());
    expect(screen.getAllByText("Saved")).toHaveLength(1);
    expect(meaning().textContent).toContain("Email address");
    expect(shown().textContent).toContain("Hidden");
  });

  it("are not undone by an older answer for its table", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    const tables = api.wire.hold("PATCH", /^\/api\/v1\/tables\//);
    const fields = api.wire.hold("PATCH", /^\/api\/v1\/fields\//);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    // The table's answer is made before the field changes, and arrives after.
    const description = await screen.findByRole("textbox", { name: "Description of Orders" });
    await user.type(description, "One row per checkout.{Control>}{Enter}{/Control}");
    await waitFor(() => expect(tables.count()).toBe(1));
    await chooseMeaning(user, "Email address");
    await waitFor(() => expect(fields.count()).toBe(1));
    fields.end();
    await waitFor(() => expect(fieldOf(api, source.id, "status")?.semanticType).toBe("email"));
    tables.end();
    await waitFor(() => expect(screen.queryByText("Saving")).toBeNull());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(meaning().textContent).toContain("Email address");
    expect((description as HTMLTextAreaElement).value).toBe("One row per checkout.");
  });

  it("keep a failed change with its Retry while other changes save, and Retry sends it again", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    api.fieldFailures.push(refuse(503, "unavailable", "Novi's server is restarting. Try again."));
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });

    await chooseMeaning(user, "Email address");
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeTruthy();
    // What was chosen stays chosen, not saved.
    expect(meaning().textContent).toContain("Email address");

    await chooseShown(user, "Hidden");
    await waitFor(() => expect(fieldOf(api, source.id, "status")?.visibility).toBe("hidden"));
    expect(screen.getByText("Novi's server is restarting. Try again.")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(fieldOf(api, source.id, "status")?.semanticType).toBe("email"));
    expect(fieldPatches(api).at(-1)?.body).toMatchObject({ semanticType: "email" });
    await waitFor(() =>
      expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull(),
    );
  });
});

describe("two saves of one property that cross", () => {
  it("leave the newer value, and no error whose Retry does nothing", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    api.wire.interrupt("PATCH", /^\/api\/v1\/fields\//, () =>
      refuse(503, "unavailable", "Novi's server is restarting. Try again."),
    );
    const held = api.wire.hold("PATCH", /^\/api\/v1\/fields\//);
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });

    await chooseMeaning(user, "Email address");
    await waitFor(() => expect(held.count()).toBe(1));
    await chooseMeaning(user, "Name");
    // The first fails; the second, chosen after it, is what stands.
    held.release();
    await waitFor(() => expect(fieldPatches(api)).toHaveLength(2));
    held.end();
    await waitFor(() => expect(fieldOf(api, source.id, "status")?.semanticType).toBe("name"));
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.queryByText("Novi's server is restarting. Try again.")).toBeNull();
    expect(meaning().textContent).toContain("Name");
  });
});

describe("a change that failed to save", () => {
  it("stays, with Retry, when its row is closed or another table is shown", async () => {
    const user = userEvent.setup();
    const { api, source, orders, customers } = shop();
    api.fieldFailures.push(refuse(503, "unavailable", "Novi's server is restarting. Try again."));
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);

    await user.click(await screen.findByRole("button", { name: "More about Status" }));
    const description = screen.getByRole("textbox", { name: "Description of Status" });
    await user.type(description, "Where the order is{Control>}{Enter}{/Control}");
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeTruthy();

    // Closed and opened again: still there.
    await user.click(screen.getByRole("button", { name: "Less about Status" }));
    await user.click(screen.getByRole("button", { name: "More about Status" }));
    expect(
      (screen.getByRole("textbox", { name: "Description of Status" }) as HTMLTextAreaElement).value,
    ).toBe("Where the order is");
    expect(screen.getByText("Novi's server is restarting. Try again.")).toBeTruthy();

    // Another table, and back; the list marks the one with a change not saved.
    const list = screen.getByRole("list", { name: "Tables" });
    expect(within(list).getByRole("link", { name: /Orders/ }).textContent).toContain("Not saved");
    await user.click(within(list).getByRole("link", { name: /Customers/ }));
    await screen.findByRole("textbox", { name: "Display name of the table public.customers" });
    await user.click(within(list).getByRole("link", { name: /Orders/ }));
    await user.click(await screen.findByRole("button", { name: "More about Status" }));
    expect(
      (screen.getByRole("textbox", { name: "Description of Status" }) as HTMLTextAreaElement).value,
    ).toBe("Where the order is");

    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(fieldOf(api, source.id, "status")?.description).toBe("Where the order is"),
    );
    expect(customers.id).not.toBe(orders.id);
  });

  it("asks before the page is left with it", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    api.fieldFailures.push(refuse(503, "unavailable", "Novi's server is restarting. Try again."));
    const app = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });
    await chooseMeaning(user, "Email address");
    expect(await screen.findByText("Novi's server is restarting. Try again.")).toBeTruthy();

    act(() => {
      void app.router.navigate({ to: "/admin/datasources" });
    });
    const dialog = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(app.router.state.location.pathname).toBe(`/admin/data-model/${source.id}/${orders.id}`);
    expect(screen.getByText("Novi's server is restarting. Try again.")).toBeTruthy();
  });

  it("sends nothing more, and says nothing, once the person has left with saves on their way", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    const held = api.wire.hold("PATCH", /^\/api\/v1\/fields\//);
    const app = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });
    // One change is on its way and another waits behind it.
    await chooseMeaning(user, "Email address");
    await chooseShown(user, "Hidden");
    await waitFor(() => expect(held.count()).toBe(1));

    act(() => {
      void app.router.navigate({ to: "/admin/datasources" });
    });
    const dialog = await screen.findByRole("alertdialog", { name: "Leave while saving?" });
    await user.click(within(dialog).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(app.router.state.location.pathname).toBe("/admin/datasources"));

    // The first answer comes after the person confirmed leaving: the second is never sent.
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fieldPatches(api)).toHaveLength(1);
    expect(fieldOf(api, source.id, "status")?.visibility).not.toBe("hidden");
    expect(screen.queryByText("Saved")).toBeNull();
  });
});

/** A table with one amount, written as a currency. */
function priced() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), { name: "Shop" });
  const orders = table(
    source.id,
    "orders",
    [
      field("total", {
        displayName: "Total",
        baseType: "decimal",
        databaseType: "numeric",
        display: { format: { style: "currency", currency: "USD" } },
      }),
    ],
    { schema: "public", displayName: "Orders" },
  );
  api.seed(source, [orders]);
  return { api, source, orders };
}

describe("an undo offered for a saved change", () => {
  it("goes when the source's data model is left, and what was saved is still said", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = shop();
    const app = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await screen.findByRole("combobox", { name: "Meaning of Status" });
    await chooseMeaning(user, "Email address");
    expect(await screen.findByRole("button", { name: "Undo" })).toBeTruthy();

    // Another table of the source is still inside it.
    await act(() =>
      app.router.navigate({
        to: "/admin/data-model/$datasourceId",
        params: { datasourceId: source.id },
      }),
    );
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();

    await act(() => app.router.navigate({ to: "/admin/datasources" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(fieldPatches(api)).toHaveLength(1);
  });
});

describe("the currency code of a field", () => {
  it("is dropped by Escape, and saved by leaving the field", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = priced();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Total" }));
    const code = () => screen.getByRole("textbox", { name: "Currency code" });

    await user.clear(code());
    await user.type(code(), "EUR");
    await user.keyboard("{Escape}");
    expect(code()).toHaveProperty("value", "USD");
    await user.click(screen.getByRole("button", { name: "Less about Total" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fieldPatches(api)).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "More about Total" }));
    await user.clear(code());
    await user.type(code(), "eur");
    await user.tab();
    await waitFor(() => expect(fieldPatches(api)).toHaveLength(1));
    expect(fieldPatches(api)[0]?.body).toMatchObject({
      display: { format: { style: "currency", currency: "EUR" } },
    });
  });
});

describe("the decimal places of a field", () => {
  it("are saved once typed whole, never a number on the way or part of an entry", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = priced();
    openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Total" }));
    const places = () =>
      screen.getByRole<HTMLInputElement>("spinbutton", { name: "Decimal places" });

    await user.type(places(), "2 places");
    await user.tab();
    expect(places().value).toBe("2 places");
    expect(screen.getByRole("alert").textContent).toBe(
      "Type the number with digits only, like 1000.",
    );
    // Nor the 1 on the way to a number that is not whole, which is then neither saved nor undone.
    await user.clear(places());
    await user.type(places(), "1.5");
    await user.tab();
    expect(screen.getByRole("alert").textContent).toBe("Type a whole number, like 1000.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fieldPatches(api)).toHaveLength(0);
    expect(screen.queryByText("Saved")).toBeNull();
    await user.clear(places());
    await user.type(places(), "10");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fieldPatches(api)).toHaveLength(0);
    await user.tab();
    await waitFor(() => expect(fieldPatches(api)).toHaveLength(1));
    expect(fieldPatches(api)[0]?.body).toMatchObject({
      display: { format: { minimumFractionDigits: 10, maximumFractionDigits: 10 } },
    });
  });
});

it("keeps the draft and the name it started from when another administrator saves first", async () => {
  const { api, source, orders } = shop();
  const user = userEvent.setup();
  const { queryClient } = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
  const name = await screen.findByRole<HTMLInputElement>("textbox", {
    name: "Display name of the field status",
  });
  await user.clear(name);
  await user.type(name, "My status");
  const saved = fieldOf(api, source.id, "status");
  if (!saved) throw Error();
  saved.displayName = "Current status";
  await act(() => queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.table) }));
  expect(name.value).toBe("My status");
  await user.keyboard("{Enter}");
  await screen.findByText(/This field changed/);
  expect(name.value).toBe("My status");
  expect(screen.getByRole("alert").textContent).toContain("Current status");
  await user.click(screen.getByRole("button", { name: "Save my change" }));
  await waitFor(() => expect(fieldOf(api, source.id, "status")?.displayName).toBe("My status"));
});

describe("how a field is written, changed by someone else while it is edited", () => {
  const EDITS = [
    { control: "Decimal places", role: "spinbutton", typed: "3", format: { currency: "USD" } },
    { control: "Currency code", role: "textbox", typed: "EUR", format: { currency: "EUR" } },
  ] as const;
  for (const { control, role, typed, format } of EDITS) {
    it(`keeps what is typed in ${control}, and asks before saving it over theirs`, async () => {
      const user = userEvent.setup();
      const { api, source, orders } = priced();
      const { queryClient } = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
      await user.click(await screen.findByRole("button", { name: "More about Total" }));
      const input = screen.getByRole<HTMLInputElement>(role, { name: control });
      await user.clear(input);
      await user.type(input, typed);
      const saved = fieldOf(api, source.id, "total");
      if (!saved) throw new Error("No field");
      // Neither control is there for a number written short.
      saved.display = { format: { notation: "compact", maximumFractionDigits: 1 } };
      await act(() => queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.table) }));
      expect(input.isConnected).toBe(true);
      expect(input.value).toBe(typed);
      await user.keyboard("{Enter}");
      await screen.findByText(/This field changed/);
      expect(saved.display).toMatchObject({ format: { notation: "compact" } });
      await user.click(screen.getByRole("button", { name: "Save my change" }));
      await waitFor(() =>
        expect(fieldOf(api, source.id, "total")?.display).toMatchObject({
          format: { style: "currency", ...format },
        }),
      );
    });
  }

  it("shows theirs once the edit is dropped", async () => {
    const user = userEvent.setup();
    const { api, source, orders } = priced();
    const { queryClient } = openApp(`/admin/data-model/${source.id}/${orders.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Total" }));
    await user.type(screen.getByRole("spinbutton", { name: "Decimal places" }), "3");
    const saved = fieldOf(api, source.id, "total");
    if (!saved) throw new Error("No field");
    saved.display = { format: { notation: "compact", maximumFractionDigits: 1 } };
    await act(() => queryClient.invalidateQueries({ queryKey: apiKey(metadataRoutes.table) }));
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("spinbutton", { name: "Decimal places" })).toBeNull(),
    );
    expect(fieldPatches(api)).toHaveLength(0);
  });
});
