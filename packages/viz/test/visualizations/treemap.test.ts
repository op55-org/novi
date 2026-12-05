import * as fixtures from "../../src/fixtures.ts";
import { treemap } from "../../src/visualizations/treemap/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(treemap, {
  fits: fixtures.revenueByProduct,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
  stored: { path: ["product__title"] },
  resolvesTo: { path: ["product__title"], value: "sum_total" },
  gone: { path: [GONE, "product__category"] },
});
