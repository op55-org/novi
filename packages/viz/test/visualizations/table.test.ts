import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { table } from "../../src/visualizations/table/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";

describeVisualization(table, {
  fits: () => fixtures.rawOrders(60),
  stored: { order: ["status", "id"], hidden: ["discount"], totals: true },
  resolvesTo: { hidden: ["discount"], totals: true },
  gone: { order: [GONE, "id"], hidden: [GONE] },
});

describe("a table's totals row", () => {
  it("totals the measures that add up, and names those that do not as not totalled", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
        {
          name: "average",
          displayName: "Average",
          baseType: "float",
          kind: "aggregation",
          additive: false,
        },
        {
          name: "median",
          displayName: "Median",
          baseType: "float",
          kind: "aggregation",
          additive: false,
        },
      ],
      [
        ["A", 3, 1.5, 2],
        ["B", 4, 2.5, 3],
      ],
    );
    const drawn = await draw("table", result, {
      totals: true,
      hidden: ["median"],
      columns: { average: { title: "Mean" } },
    });
    if (drawn.drawing.kind !== "grid") throw new Error("not a grid");
    expect(drawn.drawing.totals).toEqual({ count: "sum" });
    expect(drawn.drawing.untotalled).toEqual([{ column: "average", name: "Mean is not totalled" }]);
  });
});
