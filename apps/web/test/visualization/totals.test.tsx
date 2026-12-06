import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  Visualization,
  VisualizationRegistryProvider,
} from "../../src/features/visualization/index.ts";
import { TooltipProvider } from "../../src/ui/index.ts";
import { registry, renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A table's totals row totals only the measures that add up. Under one
 * that does not, the cell is marked to show nothing (not even the "Total"
 * Herceg writes in the first column without a total), and its accessible
 * name says the measure is not totalled. The cells are Herceg's, used
 * again for other columns: a mark never outlives the column it was for,
 * and never costs a column its total.
 */
describe("a table's totals row", () => {
  useBoxes();

  const result = fixtures.makeResult(
    [
      {
        name: "average",
        displayName: "Average",
        baseType: "float",
        kind: "aggregation",
        additive: false,
      },
      { name: "team", displayName: "Team", baseType: "string" },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    [
      [1.5, "A", 3],
      [2.5, "B", 4],
    ],
  );

  /** The totals row's cells, in the order of their columns. */
  const totals = (grid: HTMLElement) => {
    const rows = grid.querySelectorAll("[role=row]");
    return [...(rows[rows.length - 1]?.querySelectorAll("[role=gridcell]") ?? [])].sort(
      (a, b) => Number(a.getAttribute("aria-colindex")) - Number(b.getAttribute("aria-colindex")),
    );
  };
  /** What a cell shows: nothing where it is marked as not totalled, else its text. */
  const shown = (cell: Element) => (cell.hasAttribute("data-untotalled") ? "" : cell.textContent);

  it("leaves a measure that does not add up empty, named as not totalled", async () => {
    renderWithRegistry(
      <Visualization
        run={{ status: "done", result }}
        type="table"
        settings={{ totals: true }}
        label="Teams"
      />,
    );
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(totals(grid).map(shown)).toEqual(["", "", "7"]));
    const [average, team, count] = totals(grid);
    expect(average?.getAttribute("aria-label")).toBe("Average is not totalled");
    expect(team?.hasAttribute("aria-label")).toBe(false);
    expect(count?.hasAttribute("aria-label")).toBe(false);
  });

  it("shows a column's total in a cell that was drawn for a measure not totalled", async () => {
    const table = (settings: Record<string, unknown>) => (
      <VisualizationRegistryProvider registry={registry}>
        <TooltipProvider>
          <Visualization
            run={{ status: "done", result }}
            type="table"
            settings={{ totals: true, ...settings }}
            label="Teams"
          />
        </TooltipProvider>
      </VisualizationRegistryProvider>
    );
    const { rerender } = renderWithRegistry(
      <Visualization
        run={{ status: "done", result }}
        type="table"
        settings={{ totals: true }}
        label="Teams"
      />,
    );
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(totals(grid).map(shown)).toEqual(["", "", "7"]));

    // The columns change places: the cell that was Average's is drawn for Count, and
    // "Total" stands under Team, the first column that has none.
    rerender(table({ order: ["count", "team", "average"] }));
    await waitFor(() => expect(totals(grid).map(shown)).toEqual(["7", "Total", ""]));
    const [count, , average] = totals(grid);
    expect(count?.textContent).toBe("7");
    expect(count?.hasAttribute("aria-label")).toBe(false);
    expect(average?.getAttribute("aria-label")).toBe("Average is not totalled");

    // Average hidden: no cell stays marked for it.
    rerender(table({ order: ["count", "team", "average"], hidden: ["average"] }));
    await waitFor(() => expect(totals(grid).map(shown)).toEqual(["7", "Total"]));
    for (const cell of totals(grid)) expect(cell.hasAttribute("aria-label")).toBe(false);
  });
});
