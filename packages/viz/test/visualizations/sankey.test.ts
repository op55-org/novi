import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { sankey } from "../../src/visualizations/sankey/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(sankey, {
  fits: fixtures.ordersByChannelAndCategory,
  misfits: { result: fixtures.revenueByCategory, reason: /two groupings of names/ },
  stored: { source: "channel", target: "product__category", value: "count" },
  resolvesTo: { source: "channel", target: "product__category", value: "count" },
  gone: { source: GONE },
});

describe("a Sankey diagram's nodes", () => {
  const flows = () =>
    fixtures.makeResult(
      [
        { name: "source", displayName: "From", baseType: "string" },
        { name: "target", displayName: "To", baseType: "string" },
        { name: "count", baseType: "integer", kind: "aggregation", additive: true },
      ],
      [
        ["Ads", "Shop", 5],
        ["Mail", "Shop", 3],
        ["Shop", null, 2],
      ],
    );

  it("are listed, each in its color, sources first, the empty end neutral", async () => {
    const drawn = await draw("sankey", flows());
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const { series } = drawn.drawing;
    expect(series.map((one) => one.label)).toEqual(["Ads", "Mail", "Shop", "(empty)"]);
    const colors = new Set(series.map((one) => one.color));
    expect(colors.size).toBe(4);
  });

  it("take the color and the name a person sets for each", async () => {
    const result = flows();
    const drawn = await draw("sankey", result, {
      seriesSettings: { Shop: { color: "#7a3fb2", title: "Store" } },
    });
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.series.find((one) => one.key === "Shop")).toMatchObject({
      label: "Store",
      color: "#7a3fb2",
    });
    const svg = render(drawn.drawing, result);
    expect(svg.toLowerCase()).toContain("#7a3fb2");
    expect(
      readDrawing(svg)
        .labels.map((label) => label.text)
        .join(" "),
    ).toContain("Store");
  });
});
