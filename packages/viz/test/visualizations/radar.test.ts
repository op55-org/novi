import * as fixtures from "../../src/fixtures.ts";
import { radar } from "../../src/visualizations/radar/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(radar, {
  fits: fixtures.revenueByCategoryAndYear,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /3 to 24 values/ },
  stored: { spokes: "product__category", series: "created_at_year" },
  resolvesTo: { spokes: "product__category", series: "created_at_year", value: "sum_total" },
  gone: { spokes: GONE },
});
