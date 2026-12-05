import * as fixtures from "../../src/fixtures.ts";
import { progress } from "../../src/visualizations/progress/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";

describeVisualization(progress, {
  fits: fixtures.totalRevenue,
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { value: "sum_total", goal: 1_500_000 },
  resolvesTo: { value: "sum_total", goal: 1_500_000 },
  gone: { value: GONE },
});
