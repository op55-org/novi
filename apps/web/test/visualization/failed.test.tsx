import { NoviError } from "@novi/core";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Visualization, type VisualizationRun } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A run that failed, in the drawing's place: what failed, why, and Retry;
 * in a box too small for all of it, a line that fits, with why on demand.
 */

const failed: VisualizationRun = {
  status: "failed",
  error: new NoviError("query-failed", "The database refused the query."),
};

function draw(onRetry: () => void) {
  renderWithRegistry(
    <Visualization run={failed} type="auto" settings={{}} label="Orders" onRetry={onRetry} />,
  );
}

describe("a failed run in a box with room", () => {
  useBoxes(640, 400);

  it("says what failed and why, and offers Retry", async () => {
    const onRetry = vi.fn();
    draw(onRetry);
    const alert = await screen.findByRole("alert");
    expect(
      within(alert).getByRole("heading", { name: "This question could not run" }),
    ).toBeTruthy();
    expect(alert.textContent).toContain("The database refused the query.");
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe("a failed run in a small box", () => {
  useBoxes(200, 110);

  it("fits on a line with Retry, and says why when asked", async () => {
    const onRetry = vi.fn();
    draw(onRetry);
    const alert = await screen.findByRole("alert");
    expect(within(alert).getByRole("heading", { name: "Could not run" })).toBeTruthy();
    expect(alert.textContent).not.toContain("The database refused the query.");
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
    await userEvent.click(within(alert).getByRole("button", { name: "Why?" }));
    expect(await screen.findByText("The database refused the query.")).toBeTruthy();
  });
});
