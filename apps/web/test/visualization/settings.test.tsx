import type { ResultSet } from "@novi/core";
import type { StoredSettings } from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Visualization, VisualizationSettings } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A page's part: the settings panel and the visualization beside it, the
 * settings kept as the page would keep them, and shown so tests can read
 * what is stored.
 */
function Page({
  result,
  type,
  start = {},
  onRender,
}: {
  result: ResultSet;
  type: string;
  start?: StoredSettings;
  onRender?: () => void;
}) {
  const [settings, setSettings] = useState<StoredSettings>(start);
  return (
    <>
      <div data-testid="drawing">
        <Visualization
          run={{ status: "done", result }}
          type={type}
          settings={settings}
          onRender={onRender}
        />
      </div>
      <div data-testid="panel">
        <VisualizationSettings
          result={result}
          type={type}
          settings={settings}
          onChange={setSettings}
        />
      </div>
      <output data-testid="stored">{JSON.stringify(settings)}</output>
    </>
  );
}

const stored = () => JSON.parse(screen.getByTestId("stored").textContent ?? "{}") as StoredSettings;
const drawnText = () => screen.getByTestId("drawing").querySelector("svg")?.textContent ?? "";

describe("the settings panel", () => {
  useBoxes();

  it("shows what the visualization draws with now, while nothing is stored", async () => {
    renderWithRegistry(<Page result={fixtures.revenueByMonth()} type="line" />);
    const x = await screen.findByLabelText("X axis");
    expect(x.textContent).toContain("Created at: Month");
    const shape = screen.getByRole("radiogroup", { name: "Line shape" });
    expect(within(shape).getByRole<HTMLInputElement>("radio", { name: "Straight" }).checked).toBe(
      true,
    );
    expect(stored()).toEqual({});
  });

  it("stores only what was changed, applies it at once, and puts it back to automatic", async () => {
    const onRender = vi.fn();
    renderWithRegistry(
      <Page result={fixtures.revenueByMonthAndCategory()} type="line" onRender={onRender} />,
    );
    const user = userEvent.setup();
    const title = await screen.findByLabelText("Y axis title");
    await waitFor(() => expect(onRender).toHaveBeenCalled());
    expect(drawnText()).toContain("Sum of Total");

    await user.clear(title);
    await user.type(title, "Takings");
    // The title was written for the column drawn: that column stays chosen with it.
    expect(stored()).toEqual({ yTitle: "Takings", y: ["sum_total"] });
    // The resolved settings reach the drawing: the axis is titled as typed.
    await waitFor(() => expect(drawnText()).toContain("Takings"));

    await user.click(screen.getByRole("switch", { name: "Dots at each value" }));
    expect(stored()).toEqual({ yTitle: "Takings", y: ["sum_total"], markers: true });

    // A changed setting is marked, for sight and for screen readers, and resets on its own.
    const row = title.closest(".viz-setting");
    if (!(row instanceof HTMLElement)) throw new Error("The title has no row.");
    expect(row.dataset.changed).toBe("");
    expect(within(row).getByText(", changed")).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Put “Y axis title” back to automatic" }));
    expect(stored()).toEqual({ y: ["sum_total"], markers: true });
    await waitFor(() => expect(drawnText()).toContain("Sum of Total"));
    expect(row.dataset.changed).toBeUndefined();
  });

  it("emptying a number puts it back to automatic, rather than storing nothing", async () => {
    renderWithRegistry(
      <Page result={fixtures.revenueByMonth()} type="line" start={{ goal: 30_000 }} />,
    );
    // Its name says it was changed: "Goal line, changed".
    const goal = await screen.findByLabelText(/^Goal line/);
    expect((goal as HTMLInputElement).value).toBe("30000");
    await userEvent.setup().clear(goal);
    expect(stored()).toEqual({});
  });

  it("keeps a series' settings under its name, and removes them when reset", async () => {
    renderWithRegistry(<Page result={fixtures.revenueByMonthAndCategory()} type="line" />);
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    await user.click(await panel.findByRole("button", { name: "Books" }));
    const books = panel.getByRole("button", { name: "Books" }).closest("li");
    if (!(books instanceof HTMLElement)) throw new Error("Books has no entry.");
    const swatches = within(books).getAllByRole("radio");
    const chosen = swatches[2];
    if (chosen === undefined) throw new Error("No color to choose.");
    await user.click(chosen);
    const color = (stored().seriesSettings as Record<string, { color?: string }>)?.Books?.color;
    expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(Object.keys(stored())).toEqual(["seriesSettings"]);

    expect(books.dataset.changed).toBe("");
    await user.click(within(books).getByRole("button", { name: /back to automatic/ }));
    expect(stored()).toEqual({});
    expect(books.dataset.changed).toBeUndefined();
  });

  it("says nothing can be set while there is no result yet", () => {
    renderWithRegistry(
      <VisualizationSettings result={undefined} type="auto" settings={{}} onChange={() => {}} />,
    );
    expect(screen.queryByLabelText("X axis")).toBeNull();
  });
});
