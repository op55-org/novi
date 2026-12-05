import * as fixtures from "../../src/fixtures.ts";
import { area } from "../../src/visualizations/area/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";

describeVisualization(area, {
  fits: () => fixtures.revenueByMonthAndCategory(),
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { stack: "normalized" },
  resolvesTo: { stack: "normalized", series: "product__category" },
  gone: { series: GONE },
});
