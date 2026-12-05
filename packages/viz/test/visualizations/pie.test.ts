import * as fixtures from "../../src/fixtures.ts";
import { pie } from "../../src/visualizations/pie/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(pie, {
  fits: fixtures.revenueByCategory,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
  stored: { dimension: "product__category", value: "sum_total", style: "pie" },
  resolvesTo: { dimension: "product__category", value: "sum_total", style: "pie" },
  gone: { value: GONE },
});
