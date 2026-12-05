import * as fixtures from "../../src/fixtures.ts";
import { table } from "../../src/visualizations/table/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(table, {
  fits: () => fixtures.rawOrders(60),
  stored: { order: ["status", "id"], hidden: ["discount"], totals: true },
  resolvesTo: { hidden: ["discount"], totals: true },
  gone: { order: [GONE, "id"], hidden: [GONE] },
});
