import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { dashboard, id, textCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard } from "./harness.tsx";

useBoxes(1280, 800);
afterEach(() => vi.unstubAllGlobals());

async function open(fresh = true) {
  const api = new FakeDashboardApi();
  const draft = id();
  const cards = [textCard("Hours", { x: 0, y: 0, w: 8, h: 4 })];
  const user = userEvent.setup();
  if (!fresh) {
    api.board = dashboard({ name: "Shop", cards });
    openDashboard(api);
    await user.click(await screen.findByRole("button", { name: "Edit" }));
  } else {
    api.drafts.set(draft, {
      kind: "dashboard",
      id: draft,
      name: "Shop",
      description: null,
      collectionId: dashboard().collectionId,
      parameters: [],
      tabs: [],
      replaces: null,
      questions: [],
      cards,
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    openDashboard(api, `/drafts/${draft}`);
    await screen.findByRole("dialog", { name: "New dashboard" });
  }
  return { api, user };
}
const start = () => within(screen.getByRole("dialog", { name: "New dashboard" }));
const save = () => screen.getByRole("button", { name: "Save" });

it("lets a person fix a pasted description in the start dialog without losing the rest", async () => {
  const { api, user } = await open();
  const dialog = start();
  const name = dialog.getByRole("textbox", { name: "Name" });
  await user.type(name, " updated");
  const field = dialog.getByRole("textbox", { name: /Description/ });
  fireEvent.change(field, { target: { value: "d".repeat(10001) } });
  await user.click(dialog.getByRole("button", { name: "Open editor" }));
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(dialog.getByText("A description can be at most 10,000 characters.")).toBeDefined();
  expect(name).toHaveProperty("value", "Shop updated");
  const valid = "d".repeat(10000);
  fireEvent.change(field, { target: { value: ` ${valid} ` } });
  await user.click(dialog.getByRole("button", { name: "Open editor" }));
  await screen.findByText("Hours");
  expect(api.saves).toHaveLength(0);
  await user.click(save());
  await screen.findByRole("button", { name: "Edit" });
  expect(api.board.name).toBe("Shop updated");
  expect(api.board.description).toBe(valid);
});

it("shows a hidden character at the name in the start dialog", async () => {
  const { user } = await open();
  const dialog = start();
  const field = dialog.getByRole("textbox", { name: "Name" });
  fireEvent.change(field, { target: { value: "Shop\u200b" } });
  await user.click(dialog.getByRole("button", { name: "Open editor" }));
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(dialog.getByText(/zero-width space/)).toBeDefined();
});

for (const fresh of [true, false]) {
  const kind = fresh ? "new" : "saved";
  it(`Escape drops the inline rename on a ${kind} dashboard and a later save keeps the name at focus`, async () => {
    const { api, user } = await open(fresh);
    if (fresh) await user.click(start().getByRole("button", { name: "Open editor" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.type(name, " weekly");
    await user.tab();
    await user.type(name, " mistake{Escape}");
    expect(name).toHaveProperty("value", "Shop weekly");
    expect(api.saves).toHaveLength(0);
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.name).toBe("Shop weekly");
  });
  it(`an empty name is repairable at the ${kind} dashboard's name`, async () => {
    const { api, user } = await open(fresh);
    if (fresh) await user.click(start().getByRole("button", { name: "Open editor" }));
    const name = await screen.findByRole("textbox", { name: "Name" });
    await user.clear(name);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText("A name is needed.")).toBeDefined();
    expect(save()).toHaveProperty("disabled", true);
    await user.type(name, "Repaired");
    await user.click(save());
    await screen.findByRole("button", { name: "Edit" });
    expect(api.board.name).toBe("Repaired");
  });
}
