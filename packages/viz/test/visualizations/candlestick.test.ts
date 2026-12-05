import * as fixtures from "../../src/fixtures.ts";
import { candlestick } from "../../src/visualizations/candlestick/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";

describeVisualization(candlestick, {
  fits: fixtures.weeklyExchangeRate,
  misfits: { result: fixtures.revenueByCategory, reason: /time grouping/ },
  stored: { style: "bars" },
  resolvesTo: { x: "week", open: "open", high: "high", low: "low", close: "close" },
  gone: { close: GONE },
});
