import * as fixtures from "../../src/fixtures.ts";
import { histogram } from "../../src/visualizations/histogram/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(histogram, {
  fits: fixtures.ordersByTotalBins,
  misfits: { result: fixtures.revenueByCategory, reason: /bins/ },
  stored: { x: "total_bins", value: "count" },
  resolvesTo: { x: "total_bins", value: "count" },
  gone: { x: GONE },
});
