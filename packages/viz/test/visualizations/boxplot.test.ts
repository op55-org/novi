import * as fixtures from "../../src/fixtures.ts";
import { boxplot } from "../../src/visualizations/boxplot/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(boxplot, {
  fits: () => fixtures.rawOrders(200),
  misfits: { result: fixtures.revenueByCategory, reason: /not a summary/ },
  stored: { x: "status", y: "discount" },
  resolvesTo: { x: "status", y: "discount" },
  gone: { y: GONE },
});
