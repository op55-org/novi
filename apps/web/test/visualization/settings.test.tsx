import type { ResultSet } from "@novi/core";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  type StoredSettings,
  type VisualizationDefinition,
} from "@novi/viz";
import * as fixtures from "@novi/viz/fixtures";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Visualization, VisualizationSettings } from "../../src/features/visualization/index.ts";
import { AppRoot, renderWithRegistry, useBoxes, useConsoleRecorder } from "./harness.tsx";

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
  const [version, setVersion] = useState<number>();
  return (
    <>
      <div data-testid="drawing">
        <Visualization
          run={{ status: "done", result }}
          type={type}
          settings={settings}
          version={version}
          onRender={onRender}
        />
      </div>
      <div data-testid="panel">
        <VisualizationSettings
          result={result}
          type={type}
          settings={settings}
          version={version}
          onChange={(next, at) => {
            setSettings(next);
            setVersion(at);
          }}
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

  it("offers repeated headings by their places in the result and stores the chosen key", async () => {
    const keys = [1, 2].map((i) => `__novi_${"a".repeat(32)}_g1p${i}_${"b".repeat(32)}_amount`);
    const result = fixtures.makeResult(
      [
        { name: "item", baseType: "string" },
        ...keys.map((name) => ({
          name,
          displayName: "amount",
          baseType: "integer" as const,
          role: "measure" as const,
        })),
      ],
      [["sales", 20, 300]],
    );
    const user = userEvent.setup();
    renderWithRegistry(<Page result={result} type="number" />);
    await user.click(await screen.findByLabelText(/^Number$/));
    expect(await screen.findByRole("option", { name: "amount, 2nd" })).toBeDefined();
    await user.click(screen.getByRole("option", { name: "amount, 3rd" }));
    expect(stored().value).toBe(keys[1]);
    expect(screen.getByTestId("panel").textContent).not.toContain("__novi_");
    await waitFor(() => expect(screen.getByTestId("drawing").textContent).toContain("300"));
  });

  it("shows what the visualization draws with now, while nothing is stored", async () => {
    renderWithRegistry(<Page result={fixtures.revenueByMonthAndCategory()} type="line" />);
    // A line runs along the months: by category, its rows would share
    // places no split by a time can part, so there is no X axis to choose.
    const split = await screen.findByLabelText(/^Split by/);
    expect(split.textContent).toContain("Product → Category");
    expect(screen.queryByLabelText("X axis")).toBeNull();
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
    // Books is a category's value: the column split by stays chosen with it.
    expect(stored().series).toBe("product__category");

    expect(books.dataset.changed).toBe("");
    await user.click(within(books).getByRole("button", { name: /back to automatic/ }));
    expect(stored()).toEqual({ series: "product__category" });
    expect(books.dataset.changed).toBeUndefined();
  });

  it("offers each pair of a number and a value a name and a color of its own", async () => {
    renderWithRegistry(<Page result={fixtures.revenueAndCostByMonthAndRegion()} type="bar" />);
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    await user.click(await panel.findByRole("button", { name: "Cost, North" }));
    const pair = panel.getByRole("button", { name: "Cost, North" }).closest("li");
    if (!(pair instanceof HTMLElement)) throw new Error("The pair has no entry.");
    const chosen = within(pair).getAllByRole("radio")[2];
    if (chosen === undefined) throw new Error("No color to choose.");
    await user.click(chosen);
    await user.type(within(pair).getByLabelText("Name"), "Northern costs");
    const saved = stored().seriesSettings as Record<string, { color?: string; title?: string }>;
    expect(saved['["sum_cost","North"]']?.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(saved['["sum_cost","North"]']?.title).toBe("Northern costs");
  });

  it("says beside a choice what the drawing of this answer has to say of it", async () => {
    const orders = fixtures.rawOrders(60);
    const start = { x: "total", y: "discount" };
    renderWithRegistry(<Page result={orders} type="density" start={start} />);
    const panel = within(screen.getByTestId("panel"));
    const cells = await panel.findByRole("radiogroup", { name: /^Cells/ });
    expect(panel.queryByText("A click on a hexagon opens nothing.")).toBeNull();
    await userEvent.setup().click(within(cells).getByRole("radio", { name: "Hexagons" }));
    expect(stored()).toEqual({ ...start, shape: "hexagons" });
    expect(await panel.findByText("A click on a hexagon opens nothing.")).toBeDefined();
  });

  it("says nothing can be set while there is no result yet", () => {
    renderWithRegistry(
      <VisualizationSettings result={undefined} type="auto" settings={{}} onChange={() => {}} />,
    );
    expect(screen.queryByLabelText("X axis")).toBeNull();
  });
});

/**
 * The reviewer's rows: points each of a team and of a region, the team of
 * one named as the region of another.
 */
const teamsAndRegions = () =>
  fixtures.makeResult(
    [
      { name: "x", displayName: "X", baseType: "integer", kind: "aggregation" },
      { name: "y", displayName: "Y", baseType: "integer", kind: "aggregation" },
      { name: "team", displayName: "Team", baseType: "string" },
      { name: "region", displayName: "Region", baseType: "string" },
    ],
    [
      [1, 10, "A", "B"],
      [2, 20, "B", "A"],
      [3, 30, "A", "A"],
    ],
  );

describe("what is set for a series", () => {
  useBoxes();
  const alpha = { A: { title: "Team Alpha", color: "#e0464f" } };

  it("does not pass to the series of another column chosen in its place", async () => {
    const result = teamsAndRegions();
    renderWithRegistry(
      <Page result={result} type="scatter" start={{ color: "team", seriesSettings: alpha }} />,
    );
    const user = userEvent.setup();
    const drawing = () => screen.getByTestId("drawing");
    await waitFor(() => expect(drawing().textContent).toContain("Team Alpha"));
    await user.click(await screen.findByLabelText(/^Color by/));
    await user.click(await screen.findByRole("option", { name: "Region" }));
    expect(stored()).toEqual({ color: "region" });
    await waitFor(() => expect(drawing().textContent).not.toContain("Team Alpha"));
    expect(drawing().innerHTML).not.toContain("#e0464f");
  });

  it("stores the series value with its original private prefix", async () => {
    const team = "\ue000\ue000team";
    const result = fixtures.makeResult(teamsAndRegions().columns, [
      [1, 10, team, "X"],
      [2, 20, "B", "Y"],
      [3, 30, team, "Y"],
    ]);
    renderWithRegistry(<Page result={result} type="scatter" />);
    const button = await within(screen.getByTestId("panel")).findByRole("button", { name: team });
    const user = userEvent.setup();
    await user.click(button);
    const entry = button.closest("li");
    if (!entry) throw new Error("no team entry");
    await user.type(within(entry).getByLabelText("Name"), "Books");
    expect(stored()).toEqual({ seriesSettings: { [team]: { title: "Books" } }, color: "team" });
    await waitFor(() => expect(screen.getByTestId("drawing").textContent).toContain("Books"));
  });

  it("keeps its column chosen where it was chosen automatically", async () => {
    renderWithRegistry(<Page result={teamsAndRegions()} type="scatter" />);
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    await user.click(await panel.findByRole("button", { name: "A" }));
    const entry = panel.getByRole("button", { name: "A" }).closest("li");
    if (!(entry instanceof HTMLElement)) throw new Error("A has no entry.");
    await user.type(within(entry).getByLabelText("Name"), "Team Alpha");
    expect(stored()).toEqual({ seriesSettings: { A: { title: "Team Alpha" } }, color: "team" });
  });
});

describe("pickers that may not share a column", () => {
  useBoxes();

  it("offers for Split by no column the X axis holds as chosen", async () => {
    renderWithRegistry(<Page result={teamsAndRegions()} type="bar" start={{ x: "team" }} />);
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    await user.click(await panel.findByLabelText(/^Split by/));
    expect(await screen.findByRole("option", { name: "Region" })).toBeDefined();
    expect(screen.queryByRole("option", { name: "Team" })).toBeNull();
  });

  it("moves an X axis chosen automatically off the column chosen for Split by", async () => {
    renderWithRegistry(<Page result={teamsAndRegions()} type="bar" />);
    const user = userEvent.setup();
    const panel = within(screen.getByTestId("panel"));
    // The data mapping is closed while the automatic mapping stands.
    await user.click(await panel.findByRole("button", { name: "Data" }));
    await waitFor(() => expect(panel.getByLabelText("X axis").textContent).toContain("Team"));
    await user.click(await panel.findByLabelText(/^Split by/));
    await user.click(await screen.findByRole("option", { name: "Team" }));
    expect(stored()).toEqual({ series: "team" });
    await waitFor(() => expect(panel.getByLabelText("X axis").textContent).toContain("Region"));
    expect(panel.queryByRole("alert")).toBeNull();
  });
});

describe("the settings panel of a visualization that throws", () => {
  useBoxes();
  useConsoleRecorder();

  it("says why in its own place, and shows the settings once they can be read", async () => {
    const builtins = builtinVisualizations();
    const bar = builtins.find(({ id }) => id === "bar") as VisualizationDefinition;
    const broken: VisualizationDefinition = {
      ...bar,
      id: "broken",
      load: async () => {
        const own = await bar.load();
        return {
          ...own,
          resolve: (columns, stats, settings) => {
            if (settings.goal === 7) throw new Error("Seven is no goal");
            return own.resolve(columns, stats, settings);
          },
        };
      },
    };
    const visualizations = createVisualizationRegistry([...builtins, broken]);
    const page = (settings: StoredSettings) => (
      <AppRoot visualizations={visualizations}>
        <p>The rest of the page</p>
        <VisualizationSettings
          result={fixtures.ordersByStatus()}
          type="broken"
          settings={settings}
          onChange={() => {}}
        />
      </AppRoot>
    );
    const { rerender } = render(page({ goal: 7 }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Novi could not show these settings");
    expect(alert.textContent).toContain("Seven is no goal");
    expect(screen.getByText("The rest of the page")).toBeTruthy();

    rerender(page({ goal: 8 }));
    expect(await screen.findByRole("spinbutton", { name: /^Goal line/ })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
