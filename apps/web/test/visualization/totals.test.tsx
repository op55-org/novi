import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Visualization } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A table's totals row totals only the measures that add up. "Total"
 * stands under the first shown column that is not a measure, wherever
 * columns move and hide; a measure that does not add up has an empty
 * cell, named for assistive technology as not totalled. The cells are
 * Herceg's, used again for other columns: a name never outlives the column
 * it was for.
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
      { name: "region", displayName: "Region", baseType: "string" },
      { name: "team", displayName: "Team", baseType: "string" },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
      {
        name: "amount",
        displayName: "Amount",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    [
      [1.5, "North", "A", 3, 10],
      [2.5, "South", "B", 4, 20],
    ],
  );

  const table = (settings: Record<string, unknown>) => (
    <Visualization
      run={{ status: "done", result }}
      type="table"
      settings={{ totals: true, ...settings }}
      label="Teams"
    />
  );

  /** The totals row. */
  const totalsRow = (grid: HTMLElement) => {
    const rows = grid.querySelectorAll("[role=row]");
    const row = rows[rows.length - 1];
    if (row === undefined) throw new Error("No rows.");
    return row;
  };
  /** The totals row's cells, in the order of their columns. */
  const totals = (grid: HTMLElement) =>
    [...totalsRow(grid).querySelectorAll("[role=gridcell]")].sort(
      (a, b) => Number(a.getAttribute("aria-colindex")) - Number(b.getAttribute("aria-colindex")),
    );
  const texts = (grid: HTMLElement) => totals(grid).map((cell) => cell.textContent);
  const names = (grid: HTMLElement) => totals(grid).map((cell) => cell.getAttribute("aria-label"));

  it("says Total under the first grouping, never under a measure", async () => {
    renderWithRegistry(table({ hidden: ["region", "amount"] }));
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(texts(grid)).toEqual(["", "Total", "7"]));
    expect(names(grid)).toEqual(["Average is not totalled", null, null]);
    expect(totalsRow(grid).getAttribute("aria-label")).toBe("Total");
  });

  it("moves the word with the first shown grouping as columns move and hide", async () => {
    const { rerender } = renderWithRegistry(table({ hidden: ["amount"] }));
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(texts(grid)).toEqual(["", "Total", "", "7"]));

    rerender(table({ order: ["count", "team", "average", "region"], hidden: ["amount"] }));
    await waitFor(() => expect(texts(grid)).toEqual(["7", "Total", "", ""]));
    expect(names(grid)).toEqual([null, null, "Average is not totalled", null]);

    rerender(table({ order: ["count", "team", "average", "region"], hidden: ["amount", "team"] }));
    await waitFor(() => expect(texts(grid)).toEqual(["7", "", "Total"]));

    // No grouping shown: no cell says it, and the row keeps its name.
    rerender(table({ order: ["count", "team", "average", "region"], hidden: ["team", "region"] }));
    await waitFor(() => expect(texts(grid)).toEqual(["7", "", "30"]));
    expect(totalsRow(grid).getAttribute("aria-label")).toBe("Total");
  });

  it("never leaves a name on a cell drawn again for another column", async () => {
    const { rerender } = renderWithRegistry(table({ hidden: ["region", "count"] }));
    const grid = await screen.findByRole("grid");
    await waitFor(() => expect(texts(grid)).toEqual(["", "Total", "30"]));
    const [average] = totals(grid);
    expect(average?.getAttribute("aria-label")).toBe("Average is not totalled");

    // Average hides as Count shows: Herceg draws Count in the cell that was Average's.
    rerender(table({ hidden: ["region", "average"] }));
    await waitFor(() => expect(texts(grid)).toEqual(["Total", "7", "30"]));
    expect(average?.isConnected).toBe(true);
    expect(average?.textContent).toBe("7");
    expect(names(grid)).toEqual([null, null, null]);

    // Average back, where Count was: named again, and Count's cell is not.
    rerender(
      table({ order: ["region", "team", "average", "count", "amount"], hidden: ["region"] }),
    );
    await waitFor(() => expect(texts(grid)).toEqual(["Total", "", "7", "30"]));
    expect(names(grid)).toEqual([null, "Average is not totalled", null, null]);

    // Totals off, and on again with no measure that does not add up.
    rerender(table({ totals: false }));
    await waitFor(() =>
      expect(grid.querySelectorAll("[aria-label$='not totalled']")).toHaveLength(0),
    );
    rerender(table({ hidden: ["average"] }));
    await waitFor(() => expect(texts(grid)).toEqual(["Total", "", "7", "30"]));
    expect(names(grid)).toEqual([null, null, null, null]);
  });
});
