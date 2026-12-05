import * as fixtures from "../../src/fixtures.ts";
import { trend } from "../../src/visualizations/trend/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(trend, {
  fits: fixtures.revenueTrend,
  misfits: { result: fixtures.revenueByCategory, reason: /grouped by a time unit/ },
  stored: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
  resolvesTo: { x: "created_at_month", value: "sum_total", increaseIsGood: false },
  gone: { x: GONE },
});
