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
 * Changing a filter in its editor changes what the editor shows: only a
 * "contains" that matches case offers to stop matching case. The editor
 * opens only a filter it can build again exactly, so there is nothing of
 * the filter it does not show; that an edit keeps such options is held by
 * `editFilter`'s tests in `packages/query`.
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
  it("stops matching case when that is turned off", async () => {
    stubFieldValues({ [statusField.id]: STATUSES });
    const view = renderSentence(
      withFilter(call("contains", [col("status"), lit("Pro")], { caseSensitive: true })),
    );
    const { user, popover } = await openFilter(/^Filter: Status contains Pro/);
    const matchCase = within(popover).getByRole("checkbox", { name: "Match case" });
    expect(matchCase).toHaveProperty("checked", true);
    await user.click(matchCase);
    await user.click(within(popover).getByRole("button", { name: "Update filter" }));
    await screen.findByRole("button", { name: "Filter: Status contains Pro" });
    expect(view.query().stages[0]?.filters).toEqual([
      call("contains", [col("status"), lit("Pro")], { caseSensitive: false }),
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
