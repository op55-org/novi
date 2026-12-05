import * as fixtures from "../../src/fixtures.ts";
import { gauge } from "../../src/visualizations/gauge/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";

describeVisualization(gauge, {
  fits: fixtures.totalRevenue,
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { value: "sum_total", min: 0, max: 2_000_000 },
  resolvesTo: { value: "sum_total", min: 0, max: 2_000_000 },
  gone: { value: GONE },
});
