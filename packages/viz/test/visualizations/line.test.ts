import * as fixtures from "../../src/fixtures.ts";
import { line } from "../../src/visualizations/line/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";

describeVisualization(line, {
  fits: () => fixtures.revenueByMonthAndCategory(),
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: {
    x: "created_at_month",
    y: ["sum_total"],
    series: "product__category",
    curve: "monotone",
  },
  resolvesTo: { x: "created_at_month", y: ["sum_total"], series: "product__category" },
  gone: { y: [GONE] },
});
