import * as fixtures from "../../src/fixtures.ts";
import { bar } from "../../src/visualizations/bar/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(bar, {
  fits: fixtures.revenueByCategory,
  misfits: { result: fixtures.totalRevenue, reason: /Needs a grouping/ },
  stored: { x: "product__category", y: ["sum_total"], sort: "descending", labels: false },
  resolvesTo: { x: "product__category", y: ["sum_total"], labels: false },
  gone: { x: GONE },
});
