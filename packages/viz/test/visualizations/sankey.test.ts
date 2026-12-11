import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues } from "../../src/index.ts";
import { sankey } from "../../src/visualizations/sankey/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, itemClick, render } from "../helpers.ts";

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

describe("a click on a Sankey diagram", () => {
  const FROM = { name: "channel", displayName: "Channel", baseType: "string" } as const;
  const TO = { name: "team", displayName: "Team", baseType: "string" } as const;
  const COUNT = {
    name: "count",
    displayName: "Count",
    baseType: "integer",
    kind: "aggregation",
    additive: true,
  } as const;
  // "North" has one flow in: its node's rows are that flow's row alone.
  const flows = () =>
    fixtures.makeResult(
      [FROM, TO, COUNT],
      [
        ["Email", "North", 4],
        ["Search", "South", 6],
        ["Email", "South", 2],
      ],
    );

  it("names nothing for a node, even one of a single flow, and a flow's two ends for a flow", async () => {
    const result = flows();
    const drawn = await draw("sankey", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.sankey;
    if (info === undefined) throw new Error("no flows");
    const { items } = renderToSVG(
      { ...drawn.drawing.options, width: 640, height: 360 },
      { report: "items" },
    );
    const node = items.find((item) => item.kind === "node" && item.key?.includes('"North"'));
    if (node === undefined) throw new Error("no North node");
    expect(node.rows).toHaveLength(1);
    // Herceg gives a node no groups.
    const nodeClick = itemClick(info.table, {
      markId: "sankey",
      groups: [],
      positions: [...node.rows],
    });
    expect(clickedValues(nodeClick, { result, drawing: drawn.drawing })).toEqual([]);
    const [row] = node.rows;
    const flowClick = itemClick(info.table, {
      markId: "sankey",
      groups: [
        { field: "channel", value: "Email" },
        { field: "team", value: "North" },
      ],
      positions: row === undefined ? [] : [row],
    });
    expect(clickedValues(flowClick, { result, drawing: drawn.drawing })).toEqual([
      { column: "channel", value: "Email" },
      { column: "team", value: "North" },
      { column: "count", value: 4 },
    ]);
  });
});
