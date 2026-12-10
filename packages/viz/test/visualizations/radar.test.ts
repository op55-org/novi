import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { noticeTexts } from "../../src/index.ts";
import { radar } from "../../src/visualizations/radar/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(radar, {
  fits: fixtures.revenueByCategoryAndYear,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /3 to 24 values/ },
  stored: { spokes: "product__category", series: "created_at_year" },
  resolvesTo: { spokes: "product__category", series: "created_at_year", value: "sum_total" },
  gone: { spokes: GONE },
});

describe("a radar of one shape", () => {
  /** The colors a drawing's shapes are outlined in. */
  const strokes = (svg: string) =>
    new Set([...svg.matchAll(/stroke="(#[0-9a-f]{6})"/g)].map((match) => match[1]));

  it("is drawn in the color it says its shape has", async () => {
    const result = fixtures.revenueByCategory();
    const { drawing } = await draw("radar", result);
    if (drawing.kind !== "chart") throw new Error("a radar is a chart");
    const [shape] = drawing.series;
    expect(drawing.series).toHaveLength(1);
    expect(strokes(render(drawing, result))).toContain(shape?.color.toLowerCase());
  });

  it("is drawn in the color saved for its measure, under the title saved for it", async () => {
    const result = fixtures.revenueByCategory();
    const saved = { sum_total: { color: "#7a3fb2", title: "Takings" } };
    const { drawing } = await draw("radar", result, { seriesSettings: saved });
    if (drawing.kind !== "chart") throw new Error("a radar is a chart");
    expect(drawing.series).toEqual([{ key: "sum_total", label: "Takings", color: "#7a3fb2" }]);
    const svg = render(drawing, result);
    expect(strokes(svg)).toContain("#7a3fb2");
    // No shape is left in the color it would have had.
    const { drawing: plain } = await draw("radar", result);
    if (plain.kind !== "chart") throw new Error("a radar is a chart");
    expect(strokes(svg)).not.toContain(plain.series[0]?.color.toLowerCase());
  });
});

describe("rows sharing a radar's spoke", () => {
  const SKILL = { name: "skill", displayName: "Skill", baseType: "string" } as const;
  const measure = (additive: boolean) =>
    ({
      name: "score",
      displayName: "Score",
      baseType: "integer",
      kind: "aggregation",
      additive,
    }) as const;
  const shared = (additive: boolean) =>
    fixtures.makeResult(
      [SKILL, measure(additive)],
      [
        ["Speed", 4],
        ["Speed", 9],
        ["Power", 5],
        ["Range", 6],
      ],
    );

  it("are summed where their measure adds up, and none is left out", async () => {
    const result = shared(true);
    const drawn = await draw("radar", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.issues).toEqual([]);
    expect(readDrawing(render(drawn.drawing, result)).description).toContain("Highest: Speed 13");
  });

  it("show the last where their measure does not add up, and the others are counted", async () => {
    const result = shared(false);
    const drawn = await draw("radar", result);
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has the same Skill as a later row; the later one is shown.",
    ]);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(readDrawing(render(drawn.drawing, result)).description).toContain("Highest: Speed 9");
  });
});
