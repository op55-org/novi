import * as fixtures from "@novi/viz/fixtures";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Visualization } from "../../src/features/visualization/index.ts";
import { renderWithRegistry, useBoxes } from "./harness.tsx";

/**
 * A table's totals row totals only the measures that add up. Under one
 * that does not, the cell is empty, says nothing on screen (not even the
 * "Total" Herceg writes in the first column without a total), and its
 * accessible name says the measure is not totalled.
 */
describe("a table's totals row", () => {
  useBoxes();

  it("leaves a measure that does not add up empty, named as not totalled", async () => {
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
    renderWithRegistry(
      <Visualization
        run={{ status: "done", result }}
        type="table"
        settings={{ totals: true }}
        label="Teams"
      />,
    );
    const grid = await screen.findByRole("grid");
    const totals = () => {
      const rows = grid.querySelectorAll("[role=row]");
      return [...(rows[rows.length - 1]?.querySelectorAll("[role=gridcell]") ?? [])];
    };
    await waitFor(() => expect(totals().map((cell) => cell.textContent)).toEqual(["", "", "7"]));
    const [average, team, count] = totals();
    expect(average?.getAttribute("aria-label")).toBe("Average is not totalled");
    expect(team?.hasAttribute("aria-label")).toBe(false);
    expect(count?.hasAttribute("aria-label")).toBe(false);
  });
});
