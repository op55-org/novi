import * as fixtures from "../../src/fixtures.ts";
import { sunburst } from "../../src/visualizations/sunburst/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(sunburst, {
  fits: fixtures.revenueByProduct,
  misfits: { result: fixtures.revenueByCategory, reason: /two or three groupings/ },
  stored: { path: ["product__category", "product__title"] },
  resolvesTo: { path: ["product__category", "product__title"] },
  gone: { value: GONE },
});
