import * as fixtures from "../../src/fixtures.ts";
import { pivot } from "../../src/visualizations/pivot/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(pivot, {
  fits: fixtures.revenueByCategoryAndStatus,
  misfits: { result: fixtures.revenueByCategory, reason: /exactly two groupings/ },
  stored: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
  resolvesTo: { rows: "status", pivot: "product__category", measures: ["sum_total"] },
  gone: { rows: GONE },
});
