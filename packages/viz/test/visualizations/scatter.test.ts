import * as fixtures from "../../src/fixtures.ts";
import { scatter } from "../../src/visualizations/scatter/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(scatter, {
  fits: fixtures.customersByCity,
  misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
  stored: { x: "count", y: "sum_total", size: "count_2" },
  resolvesTo: { x: "count", y: "sum_total", size: "count_2" },
  gone: { size: GONE },
});
