import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useBoxes } from "../visualization/harness.tsx";
import { FakeDashboardApi, openDashboard } from "./harness.tsx";

/**
 * The question picker of a dashboard reads its list a part at a time: one
 * that could not be read says so with Retry, and is never drawn as a list
 * with nothing in it.
 */

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the dashboard's question picker", () => {
  useBoxes(1200, 800);

  it("says the questions could not be loaded, with Retry, never that there are none", async () => {
    const api = new FakeDashboardApi();
    api.refuseSearch = {
      status: 503,
      body: { error: { code: "unavailable", message: "Novi's server is restarting. Try again." } },
    };
    openDashboard(api);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add a question" }));
    const picker = await screen.findByRole("dialog", { name: "Add a question" });
    expect(await within(picker).findByText("Novi could not load the questions")).toBeDefined();
    expect(within(picker).queryByText("No saved questions yet.")).toBeNull();

    api.refuseSearch = null;
    await user.click(within(picker).getByRole("button", { name: "Retry" }));
    expect(await within(picker).findByRole("option", { name: /^Orders by status/ })).toBeDefined();
  });
});
