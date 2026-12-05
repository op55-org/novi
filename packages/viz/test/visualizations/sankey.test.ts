import * as fixtures from "../../src/fixtures.ts";
import { sankey } from "../../src/visualizations/sankey/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(sankey, {
  fits: fixtures.ordersByChannelAndCategory,
  misfits: { result: fixtures.revenueByCategory, reason: /two groupings of names/ },
  stored: { source: "channel", target: "product__category", value: "count" },
  resolvesTo: { source: "channel", target: "product__category", value: "count" },
  gone: { source: GONE },
});
