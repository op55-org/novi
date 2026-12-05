import * as fixtures from "../../src/fixtures.ts";
import { row } from "../../src/visualizations/row/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(row, {
  fits: fixtures.revenueByProduct,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
  stored: { x: "product__category", y: ["sum_total"] },
  resolvesTo: { x: "product__category", y: ["sum_total"] },
  gone: { x: GONE },
});
