import * as fixtures from "../../src/fixtures.ts";
import { heatmap } from "../../src/visualizations/heatmap/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(heatmap, {
  fits: fixtures.ordersByWeekdayAndHour,
  misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
  stored: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
  resolvesTo: { x: "created_at_hour_of_day", y: "created_at_day_of_week", color: "count" },
  gone: { color: GONE },
});
