import * as fixtures from "../../src/fixtures.ts";
import { number } from "../../src/visualizations/number/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";

describeVisualization(number, {
  fits: fixtures.totalRevenue,
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { value: "sum_total", label: "Revenue this year" },
  resolvesTo: { value: "sum_total", label: "Revenue this year" },
  gone: { value: GONE },
});
