import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { candlestick } from "../../src/visualizations/candlestick/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";
import { drawingFaults } from "../read.ts";

describeVisualization(candlestick, {
  fits: fixtures.weeklyExchangeRate,
  misfits: { result: fixtures.revenueByCategory, reason: /time grouping/ },
  stored: { style: "bars" },
  resolvesTo: { x: "week", open: "open", high: "high", low: "low", close: "close" },
  gone: { close: GONE },
});

describe("a candle whose open or close is outside its low and high", () => {
  it("is not drawn, and is counted", async () => {
    const [jan, feb, mar] = fixtures.periods({ year: 2026, month: 1 }, 3, "week");
    const result = fixtures.makeResult(
      [
        { name: "week", displayName: "Week", baseType: "datetime", unit: "week" },
        { name: "open", displayName: "Open", baseType: "float", kind: "aggregation" },
        { name: "high", displayName: "High", baseType: "float", kind: "aggregation" },
        { name: "low", displayName: "Low", baseType: "float", kind: "aggregation" },
        { name: "close", displayName: "Close", baseType: "float", kind: "aggregation" },
      ],
      [
        [jan ?? null, 10, 12, 9, 11],
        // A high below its body: no candle is a true picture of it.
        [feb ?? null, 11, 5, 9, 10],
        [mar ?? null, 10, 13, 9, 12],
      ],
    );
    const drawn = await draw("candlestick", result);
    expect(drawn.drawing.issues?.map((issue) => issue.message)).toEqual([
      "1 row has an open or close outside its low and high and is not shown.",
    ]);
    expect(drawingFaults(drawn.drawing, result)).toEqual([]);
  });
});
