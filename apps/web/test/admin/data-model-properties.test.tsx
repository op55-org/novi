import type { FieldEdit, TableEdit } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { undoFieldChange, undoTableChange } from "../../src/features/admin/data-model/index.ts";
import { engine } from "./engines.ts";
import { FakeNovi, field, openApp, refuse, savedSource, table } from "./harness.tsx";

/**
 * Every property an administrator can change of a table and of a field:
 * the mark of its edit, putting it back to what sync found, what is said
 * of that, and undoing it.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const EDITED_FIELD = {
  displayName: "Paid at",
  description: "When the money arrived.",
  semanticType: "created-at",
  visibility: "details",
  display: { format: { time: "%Y-%m-%d" } },
  temporalStorage: "epoch-seconds",
  foreignKey: { schema: "public", table: "days", column: "id" },
} as const;

const EDITED_TABLE = {
  displayName: "Payments",
  description: "One row per payment.",
  visible: false,
} as const;

/** A table with one field, every property of both an administrator's. */
function shop() {
  const api = new FakeNovi();
  const source = savedSource(engine("postgres"), { name: "Shop" });
  const days = table(
    source.id,
    "days",
    [field("id", { displayName: "ID", primaryKey: true, semanticType: "key" })],
    { schema: "public", displayName: "Days" },
  );
  const found = table(source.id, "payments", [field("paid_at")], { schema: "public" });
  api.seed(source, [found, days]);
  const payments = {
    ...found,
    ...EDITED_TABLE,
    edited: Object.keys(EDITED_TABLE) as TableEdit[],
    fields: found.fields.map((each) => ({
      ...each,
      ...EDITED_FIELD,
      foreignKey: { ...EDITED_FIELD.foreignKey, declaredBy: "admin" as const },
      edited: Object.keys(EDITED_FIELD) as FieldEdit[],
    })),
  };
  api.tables.set(source.id, [payments, days]);
  return { api, source, payments };
}

const FIELD: [FieldEdit, string][] = [
  ["displayName", "Display name of Paid at"],
  ["semanticType", "Meaning of Paid at"],
  ["visibility", "Where Paid at is shown"],
  ["description", "Description of Paid at"],
  ["foreignKey", "What Paid at points to"],
  ["display", "How Paid at is written"],
  ["temporalStorage", "How Paid at stores times"],
];

const TABLE: [keyof typeof EDITED_TABLE, string][] = [
  ["displayName", "Display name of Payments"],
  ["description", "Description of Payments"],
  ["visible", "Whether people see Payments"],
];

/** Puts a property back, and undoes that, as the screen and the requests show it. */
async function putBackAndUndo(property: string, what: string, path: RegExp, before: unknown) {
  const user = userEvent.setup();
  const { api, source, payments } = shop();
  const held = api.wire.hold("PATCH", path);
  openApp(`/admin/data-model/${source.id}/${payments.id}`, api);
  await user.click(await screen.findByRole("button", { name: "More about Paid at" }));
  const label = `Put back what sync found for ${what}`;

  await user.click(screen.getByRole("button", { name: label }));
  await waitFor(() => expect(held.count()).toBe(1));
  expect(api.callsTo("PATCH", path)[0]?.body).toMatchObject({ reset: [property] });
  // One answer is waited for: the button does nothing until it comes.
  expect(screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled).toBe(true);
  held.end();
  expect(await screen.findByText(`${what} put back to what sync found`)).toBeTruthy();
  expect(screen.queryByRole("button", { name: label })).toBeNull();

  await user.click(screen.getByRole("button", { name: "Undo" }));
  await waitFor(() => expect(api.callsTo("PATCH", path)).toHaveLength(2));
  const body = api.callsTo("PATCH", path)[1]?.body as Record<string, unknown>;
  const { expected: _, ...change } = body;
  expect(change).toEqual({ [property]: before });
  expect(await screen.findByText("Undone")).toBeTruthy();
  expect(await screen.findByRole("button", { name: label })).toBeTruthy();
}

describe("a field's property", () => {
  it.each(FIELD)("%s is marked as edited, put back, and undone", async (property, what) => {
    await putBackAndUndo(property, what, /^\/api\/v1\/fields\//, EDITED_FIELD[property]);
  });

  it("not edited carries no mark", async () => {
    const user = userEvent.setup();
    const { api, source, payments } = shop();
    api.tables.set(source.id, [
      { ...payments, edited: [], fields: payments.fields.map((each) => ({ ...each, edited: [] })) },
    ]);
    openApp(`/admin/data-model/${source.id}/${payments.id}`, api);
    await user.click(await screen.findByRole("button", { name: "More about Paid at" }));
    expect(screen.queryByText("Edited")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Put back what sync found/ })).toBeNull();
  });
});

describe("a table's property", () => {
  it.each(TABLE)("%s is marked as edited, put back, and undone", async (property, what) => {
    await putBackAndUndo(property, what, /^\/api\/v1\/tables\//, EDITED_TABLE[property]);
  });

  it("says that hiding does not restrict access when the table is hidden, and only then", async () => {
    const user = userEvent.setup();
    const { api, source, payments } = shop();
    openApp(`/admin/data-model/${source.id}/${payments.id}`, api);
    const seen = await screen.findByRole("switch", { name: "People see this table" });
    await user.click(seen);
    expect(await screen.findByText("Whether people see Payments")).toBeTruthy();
    expect(screen.queryByText("Hiding does not restrict access.")).toBeNull();
    await user.click(seen);
    expect(await screen.findByText("Hiding does not restrict access.")).toBeTruthy();
    expect(api.callsTo("PATCH", /^\/api\/v1\/tables\//).map((call) => call.body)).toEqual([
      { expected: expect.objectContaining({ visible: false }), visible: true },
      { expected: expect.objectContaining({ visible: true }), visible: false },
    ]);
  });
});

it("tells a table's change from its field's where both have one id", async () => {
  const user = userEvent.setup();
  const { api, source, payments } = shop();
  const fields = payments.fields.map((each) => ({ ...each, id: payments.id }));
  api.tables.set(source.id, [{ ...payments, fields }]);
  openApp(`/admin/data-model/${source.id}/${payments.id}`, api);
  const more = await screen.findByRole("button", { name: "More about Paid at" });
  const back = (what: string) =>
    screen.getByRole<HTMLButtonElement>("button", { name: `Put back what sync found for ${what}` });

  // The table's description fails, which the closed row of the field says nothing of.
  const path = /^\/api\/v1\/tables\//;
  const works = api.wire.failWhile("PATCH", path, () =>
    refuse(503, "unavailable", "Novi is restarting."),
  );
  await user.click(back("Description of Payments"));
  expect(await screen.findByText("Novi is restarting.", { exact: false })).toBeTruthy();
  const row = more.closest("li");
  if (!row) throw new Error("The field has no row.");
  expect(within(row).queryByRole("alert")).toBeNull();
  works();

  // The table's name is on its way, which the field's name does not wait for.
  const held = api.wire.hold("PATCH", path);
  await user.click(back("Display name of Payments"));
  await waitFor(() => expect(held.count()).toBe(1));
  expect(back("Display name of Payments").disabled).toBe(true);
  expect(back("Display name of Paid at").disabled).toBe(false);
});

it("shows a failed change of a closed part under its row, and under its control when opened", async () => {
  const user = userEvent.setup();
  const { api, source, payments } = shop();
  openApp(`/admin/data-model/${source.id}/${payments.id}`, api);
  await user.click(await screen.findByRole("button", { name: "More about Paid at" }));
  api.wire.failWhile("PATCH", /^\/api\/v1\/fields\//, () =>
    refuse(503, "unavailable", "Novi is restarting."),
  );
  await user.click(screen.getByRole("combobox", { name: "How Paid at stores times" }));
  await user.click(await screen.findByRole("option", { name: /^Milliseconds since 1970/ }));
  expect(await screen.findByText("Novi is restarting.", { exact: false })).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Less about Paid at" }));
  const row = screen.getByRole("button", { name: "More about Paid at" }).closest("li");
  if (!row) throw new Error("The field has no row.");
  expect(within(row).getByRole("alert").textContent).toContain("Novi is restarting.");
  await user.click(within(row).getByRole("button", { name: "Keep what was saved" }));
  expect(within(row).queryByRole("alert")).toBeNull();
});

describe("undoing", () => {
  const one = field("paid_at", {
    ...EDITED_FIELD,
    foreignKey: { ...EDITED_FIELD.foreignKey, declaredBy: "admin" },
    edited: Object.keys(EDITED_FIELD) as FieldEdit[],
  });
  const whole = table("01a24000-0000-7000-8000-00000000abcd", "payments", [], {
    ...EDITED_TABLE,
    edited: Object.keys(EDITED_TABLE) as TableEdit[],
  });

  it.each(FIELD)("a field's %s sends back an administrator's, or puts back sync's", (property) => {
    const change = { [property]: null };
    const before = { [property]: EDITED_FIELD[property] };
    expect(undoFieldChange(one, change)).toEqual(before);
    expect(undoFieldChange(one, { reset: [property] })).toEqual(before);
    expect(undoFieldChange({ ...one, edited: [] }, change)).toEqual({ reset: [property] });
  });

  it("a key's removal sends no key back when there was none", () => {
    const none = { ...one, foreignKey: null };
    const key = { schema: null, table: "t", column: "id" };
    expect(undoFieldChange(none, { foreignKey: key })).toEqual({ foreignKey: null });
  });

  it.each(TABLE)("a table's %s sends back an administrator's, or puts back sync's", (property) => {
    const before = { [property]: EDITED_TABLE[property] };
    expect(undoTableChange(whole, { reset: [property] })).toEqual(before);
    expect(undoTableChange({ ...whole, edited: [] }, before)).toEqual({ reset: [property] });
  });

  it("a change of several properties takes each its own way", () => {
    const change = { semanticType: "foreign-key", foreignKey: EDITED_FIELD.foreignKey };
    expect(undoFieldChange({ ...one, edited: ["semanticType"] }, change)).toEqual({
      semanticType: "created-at",
      reset: ["foreignKey"],
    });
  });
});
