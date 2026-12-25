import type { Parameter } from "@novi/core";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { statusField } from "../questions/fixtures.tsx";
import { useBoxes } from "../visualization/harness.tsx";
import { columnTarget, dashboard, parameter, questionCard } from "./fixtures.ts";
import { FakeDashboardApi, openDashboard, QUESTIONS, shownOf } from "./harness.tsx";

useBoxes(1200, 800);
afterEach(() => vi.unstubAllGlobals());

const fixed: Parameter["values"] = {
  source: "list",
  options: [{ value: "Paid", label: "Paid orders" }],
};
const column = [{ value: "Open" }, { value: "Paid" }];
const complete = { truncated: false, timedOut: false, someFailed: false };

function openStatus(
  values: Parameter["values"],
  initial?: string,
  operator?: Parameter["operator"],
) {
  const api = new FakeDashboardApi();
  const status = parameter("Status", "text", { id: "status", values, default: initial, operator });
  const question = QUESTIONS.orders.question;
  const card = questionCard(
    shownOf(question),
    { x: 0, y: 0, w: 6, h: 4 },
    {
      questionId: question.id,
      wiring: [{ parameterId: "status", target: columnTarget("status") }],
    },
  );
  api.board = dashboard({ parameters: [status], cards: [card] });
  api.filterValues.set("status", {
    ...complete,
    values: values?.source === "list" ? values.options : values ? column : [],
  });
  api.fieldValues.set(statusField.id, { ...complete, values: column });
  openDashboard(api);
  const user = userEvent.setup();
  const filter = () => screen.getByRole("button", { name: /^Status/ });
  const edit = async () => {
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await screen.findByRole("button", { name: "Save" });
    await user.click(filter());
    const drawer = within(await screen.findByRole("dialog", { name: "Status" }));
    await waitFor(() =>
      expect(drawer.getByRole("combobox", { name: "Orders" }).textContent).toContain("Status"),
    );
    return drawer;
  };
  const requests = () =>
    api.calls
      .filter((call) => call.path.split("?")[0]?.endsWith("/values"))
      .map((call) => call.path.split("?")[0]);
  return { api, user, filter, edit, requests };
}

it.each(["list", "targets", "free"] as const)(
  "the editor's default uses the filter's %s choices",
  async (mode) => {
    const values =
      mode === "list" ? fixed : mode === "targets" ? { source: "targets" as const } : undefined;
    const { api, user, filter, edit, requests } = openStatus(values);
    await screen.findByRole("region", { name: "Orders" });
    if (mode === "list") {
      await user.click(filter());
      await screen.findByRole("radio", { name: "Paid orders" });
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    const drawer = await edit();
    await user.click(drawer.getByText("None"));
    const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
    if (mode === "free") await defaults.findByRole("combobox");
    else await defaults.findAllByRole("radio");
    expect(
      defaults.queryAllByRole("radio").map((input) => input.closest("label")?.textContent),
    ).toEqual(mode === "list" ? ["Paid orders"] : mode === "targets" ? ["Open", "Paid"] : []);
    expect(requests()).toEqual(
      mode === "targets" ? [`/api/v1/dashboards/${api.board.id}/parameters/status/values`] : [],
    );
    if (mode === "list") {
      await user.click(defaults.getByRole("radio", { name: "Paid orders" }));
      await user.click(defaults.getByRole("button", { name: "Use as default" }));
      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Save" }));
      await screen.findByRole("button", { name: "Edit" });
      expect(api.board.parameters[0]?.default).toBe("Paid");
      expect(requests()).toEqual([]);
    }
  },
);

it("asks for no values where the comparison is typed, on the page or for its default", async () => {
  const { user, filter, edit, requests } = openStatus({ source: "targets" }, undefined, "contains");
  await screen.findByRole("region", { name: "Orders" });
  await user.click(filter());
  await within(await screen.findByRole("dialog")).findByRole("combobox");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const drawer = await edit();
  await user.click(drawer.getByText("None"));
  const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
  await defaults.findByRole("combobox");
  expect(defaults.queryAllByRole("radio")).toEqual([]);
  expect(requests()).toEqual([]);
});

it("shows a default left outside its list and makes the person replace or clear it", async () => {
  const { user, edit, requests } = openStatus(fixed, "Open");
  const drawer = await edit();
  expect(drawer.getByText(/not in the list/)).toBeDefined();
  await user.click(drawer.getByText("Open"));
  const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
  expect(defaults.getByRole("button", { name: "Use as default" }).hasAttribute("disabled")).toBe(
    true,
  );
  await user.click(await defaults.findByRole("radio", { name: "Paid orders" }));
  await user.click(defaults.getByRole("button", { name: "Use as default" }));
  expect(drawer.queryByText(/not in the list/)).toBeNull();
  expect(requests()).toEqual([]);
});

it("a changed targets filter asks only its wired field with the editor's own access", async () => {
  const { user, edit, requests } = openStatus({ source: "targets" });
  const drawer = await edit();
  await user.click(drawer.getByRole("switch", { name: "Required" }));
  await user.click(drawer.getByText("None"));
  const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
  await defaults.findByRole("radio", { name: "Paid" });
  expect(requests()).toEqual([`/api/v1/fields/${statusField.id}/values`]);
});

it("a filter unwired in the draft cannot list the saved column", async () => {
  const { user, edit, requests } = openStatus({ source: "targets" });
  const drawer = await edit();
  await user.click(drawer.getByRole("combobox", { name: "Orders" }));
  await user.click(await screen.findByRole("option", { name: "Not filtered" }));
  await user.click(drawer.getByText("None"));
  const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
  await defaults.findByRole("combobox");
  expect(requests()).toEqual([]);
});

it("a new targets filter asks its wired field before it has a saved filter id", async () => {
  const { user, edit, requests } = openStatus(undefined);
  const existing = await edit();
  await user.click(existing.getByRole("button", { name: "Remove filter" }));
  await user.click(screen.getByRole("button", { name: "Add a filter" }));
  await user.click(await screen.findByRole("menuitem", { name: "Category or text" }));
  const drawer = within(await screen.findByRole("dialog", { name: "Status" }));
  await user.click(drawer.getByText("None"));
  const defaults = within(await screen.findByRole("dialog", { name: "Default" }));
  await defaults.findByText("Paid");
  expect(defaults.getAllByRole("checkbox")).toHaveLength(2);
  expect(requests()).toEqual([`/api/v1/fields/${statusField.id}/values`]);
});
