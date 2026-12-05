import * as fixtures from "../../src/fixtures.ts";
import { funnel } from "../../src/visualizations/funnel/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(funnel, {
  fits: fixtures.checkoutFunnel,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of steps/ },
  stored: { path: ["step"], value: "count", sort: "value" },
  resolvesTo: { path: ["step"], value: "count", sort: "value" },
  gone: { path: [GONE] },
});
