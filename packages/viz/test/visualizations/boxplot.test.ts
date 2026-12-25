import { expect, it } from "vitest";
import type { VizColumn } from "../../src/columns.ts";
import * as fixtures from "../../src/fixtures.ts";
import { makeResult } from "../../src/fixtures.ts";
import { boxplot } from "../../src/visualizations/boxplot/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";

describeVisualization(boxplot, {
  fits: () => fixtures.rawOrders(200),
  misfits: { result: fixtures.revenueByCategory, reason: /not a summary/ },
  stored: { x: "status", y: "discount" },
  resolvesTo: { x: "status", y: "discount" },
  gone: { y: GONE },
});

it("spreads the first number where no measure is there and none was chosen", async () => {
  // A drawing stored with a title alone keeps its values under that title.
  const columns: VizColumn[] = [
    { name: "id", kind: "raw", baseType: "integer", role: "dimension", semanticType: "key" },
    { name: "name", kind: "raw", baseType: "string" },
    { name: "lat", kind: "raw", baseType: "float", role: "dimension", semanticType: "latitude" },
  ];
  const rows = [
    [101, "a", 1],
    [102, "a", 2],
    [103, "b", 5],
    [104, "b", 7],
  ];
  const drawn = await draw("boxplot", makeResult(columns, rows), { yTitle: "ID" });
  expect(drawn.settings).toMatchObject({ x: "name", y: "id", yTitle: "ID" });
});
