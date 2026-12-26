import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Visualization } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A chart's goal, for whoever reads the chart without seeing it: its
 * description and the keyboard's reading say what its line stands for, and
 * neither speaks of a line that is not drawn.
 */

async function drawn(settings: StoredSettings) {
  const onRender = vi.fn();
  const { container } = renderWithRegistry(
    <Visualization
      run={{ status: "done", result: fixtures.revenueByMonth() }}
      type="line"
      settings={{ y: ["sum_total", "count"], ...settings }}
      label="Sales"
      onRender={onRender}
    />,
  );
  await waitFor(() => expect(onRender).toHaveBeenCalled());
  const figure = container.querySelector<HTMLElement>("[role=figure]");
  if (figure === null) throw new Error("No chart was drawn.");
  const description = (figure.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
  /** What is read after the values Herceg reads at the cursor's place. */
  const read = () => container.querySelector(".viz-chart > [aria-live]")?.textContent;
  return { figure, description, read };
}

describe("a chart's goal", () => {
  useBoxes();

  it("is read after every series at a place, each time they are asked for", async () => {
    const { figure, description, read } = await drawn({ goal: 500, goalFor: "count" });
    expect(description).toContain("Goal for Count: 500");
    expect(read()).toBe("");
    figure.focus();
    const user = userEvent.setup();
    await user.keyboard("{ArrowRight}");
    expect(read()).toBe("");
    await user.keyboard("i");
    expect(read()).toBe("Goal for Count: 500.");
    const first = document.querySelector(".viz-chart > [aria-live] > *");
    await user.keyboard("i");
    expect(read()).toBe("Goal for Count: 500.");
    // Put there again, so it is heard again.
    expect(document.querySelector(".viz-chart > [aria-live] > *")).not.toBe(first);
  });

  it("is not read where the axis cannot show it, which is said beside the chart", async () => {
    const { figure, description, read } = await drawn({ goal: 2_000_000, yMax: 1_000_000 });
    const said = "Goal for Sum of Total (2,000,000.00) is outside what the chart shows.";
    expect((await screen.findByRole("note")).textContent).toContain(said);
    expect(description).toContain(said);
    expect(description).not.toContain("Rule");
    figure.focus();
    await userEvent.setup().keyboard("{ArrowRight}i");
    expect(read()).toBeUndefined();
  });
});
