import * as fixtures from "../../src/fixtures.ts";
import { combo } from "../../src/visualizations/combo/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(combo, {
  fits: () => fixtures.revenueByMonth(),
  misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
  stored: { y: ["sum_total", "avg_total"] },
  resolvesTo: { x: "created_at_month", y: ["sum_total", "avg_total"] },
  gone: { y: ["sum_total", GONE] },
});
