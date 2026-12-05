import * as fixtures from "../../src/fixtures.ts";
import { map } from "../../src/visualizations/map/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(map, {
  fits: fixtures.customersByCity,
  misfits: { result: fixtures.revenueByCategory, reason: /latitude and a longitude/ },
  stored: { size: "sum_total", name: "city" },
  resolvesTo: { latitude: "latitude", longitude: "longitude", size: "sum_total", name: "city" },
  gone: { latitude: GONE },
});
