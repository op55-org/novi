import { call, col, lit } from "@novi/core";
import { addFilter } from "@novi/query";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  metadata,
  ordersQuery,
  renderSentence,
  statusField,
  stubFieldValues,
} from "./fixtures.tsx";

/**
 * Changing a filter in its editor changes what the editor shows and keeps
 * the rest of the filter: a "contains" that matches case still does once
 * its value changes, and only such a filter offers to stop matching case.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

const STATUSES = {
  values: ["Processing", "Shipped"].map((value) => ({ value })),
  truncated: false,
  timedOut: false,
  someFailed: false,
};

const withFilter = (filter: ReturnType<typeof call>) =>
  addFilter(ordersQuery(), 0, filter, { metadata: metadata.provider }).query;

async function openFilter(name: RegExp) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name }));
  const popover = await screen.findByRole("dialog", { name: "Filter" });
  return { user, popover };
}

describe("changing a filter", () => {
  it("keeps matching case when its value changes, and stops when that is turned off", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    const view = renderSentence(
      withFilter(call("contains", [col("status"), lit("Pro")], { caseSensitive: true })),
    );
    let { user, popover } = await openFilter(/^Filter: Status contains Pro/);
    const value = within(popover).getByRole("textbox", { name: "Value" });
    await user.clear(value);
    await user.type(value, "Ship");
    await user.click(within(popover).getByRole("button", { name: "Update filter" }));
    await screen.findByRole("button", { name: /^Filter: Status contains Ship/ });
    expect(view.query().stages[0]?.filters).toEqual([
      call("contains", [col("status"), lit("Ship")], { caseSensitive: true }),
    ]);

    ({ user, popover } = await openFilter(/^Filter: Status contains Ship/));
    const matchCase = within(popover).getByRole("checkbox", { name: "Match case" });
    expect(matchCase).toHaveProperty("checked", true);
    await user.click(matchCase);
    await user.click(within(popover).getByRole("button", { name: "Update filter" }));
    await screen.findByRole("button", { name: "Filter: Status contains Ship" });
    expect(view.query().stages[0]?.filters).toEqual([
      call("contains", [col("status"), lit("Ship")], { caseSensitive: false }),
    ]);
  });

  it("offers no case control on a filter that does not match case", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    renderSentence(withFilter(call("contains", [col("status"), lit("Pro")])));
    const { popover } = await openFilter(/^Filter: Status contains Pro/);
    expect(within(popover).getByRole("textbox", { name: "Value" })).toBeDefined();
    expect(within(popover).queryByRole("checkbox", { name: "Match case" })).toBeNull();
  });
});
