import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { noticeTexts, type StoredSettings } from "../../src/index.ts";
import { histogram } from "../../src/visualizations/histogram/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { beyond, readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(histogram, {
  fits: fixtures.ordersByTotalBins,
  misfits: { result: fixtures.revenueByCategory, reason: /bins/ },
  stored: { x: "total_bins", value: "count" },
  resolvesTo: { x: "total_bins", value: "count" },
  gone: { x: GONE },
});

describe("histogram of bins the query made", () => {
  it("draws every bin, those below the bins' origin too, as tall as its count", async () => {
    const result = fixtures.binsAroundOrigin();
    const drawn = await draw("histogram", result);
    const read = readDrawing(render(drawn.drawing, result));
    const bars = [...read.boxes].sort((a, b) => a.x0 - b.x0);
    expect(bars).toHaveLength(4);
    const heights = bars.map((bar) => bar.y1 - bar.y0);
    const unit = (heights[0] ?? 0) / 1;
    expect(heights.map((height) => Math.round(height / unit))).toEqual([1, 2, 3, 4]);
    // Each bin is as wide as the others, and they meet: none is cut.
    for (const bar of bars) expect(beyond(bar, bar.plot)).toBe(0);
    expect(drawn.drawing.issues).toEqual([]);
  });

  it("names a bin by its range alone, never by its middle, which is no edge of it", async () => {
    const { drawing } = await draw("histogram", fixtures.binsAroundOrigin());
    if (drawing.kind !== "chart") throw new Error("not a chart");
    const { titles } = reported(drawing, { width: 640, height: 360 });
    expect(titles).toContain("Change: 10 bins 10 – 20: 4");
  });

  it("tells a bin of a negative height once, and draws none of it", async () => {
    const result = fixtures.makeResult(
      [
        { name: "x", baseType: "decimal", binning: { width: 10, origin: 0 } },
        {
          name: "n",
          displayName: "Amount",
          baseType: "decimal",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        [0, 3],
        [10, -2],
      ],
    );
    const { drawing, notices } = await draw("histogram", result);
    expect(noticeTexts(notices)).toEqual(["1 row has a negative Amount and is not shown."]);
    const { description } = readDrawing(render(drawing, result));
    expect(description).toContain("1 row has a negative Amount and is not shown.");
    expect(description).not.toMatch(/missing|Not drawn/);
  });
});

/** What the description says of the bars, after any notice. */
const saidOf = async (
  binning: { width: number; origin: number } | undefined,
  rows: readonly (readonly [number, string, number | string])[],
  settings: StoredSettings = {},
) => {
  const kind = binning ? "breakout" : "raw";
  const digits = typeof rows[0]?.[2] === "string";
  const result = fixtures.makeResult(
    [
      {
        name: "size",
        displayName: "Size",
        baseType: "float",
        kind,
        ...(binning ? { binning } : { role: "measure" as const }),
      },
      { name: "region", displayName: "Region", baseType: "string", kind },
      {
        name: "amount",
        displayName: "Amount",
        baseType: digits ? "integer" : "float",
        ...(digits ? { encoding: "string" as const } : {}),
        kind: binning ? "aggregation" : "raw",
        role: "measure",
        additive: true,
      },
    ],
    rows,
  );
  const { drawing, notices } = await draw("histogram", result, { value: "amount", ...settings });
  const svg = render(drawing, result);
  const { description } = readDrawing(svg);
  return {
    said: /Histogram of .*? to [\d,.]+\./.exec(description)?.[0],
    description,
    notices,
  };
};

describe("histogram whose sums doubles cannot hold", () => {
  const past = "9007199254740993";

  it("says the ends of the bins the query made, and of the values where it makes the bins", async () => {
    expect(
      (
        await saidOf({ width: 2, origin: 0 }, [
          [0, "N", past],
          [4, "S", "2"],
        ])
      ).said,
    ).toBe("Histogram of Size: Amount 9,007,199,254,740,995 in all, in bins from 0 to 6.");
    // About two bins of 1 to 5 reach from 0 to 6: these are the values' own ends.
    const own = await saidOf(
      undefined,
      [
        [1, "N", past],
        [5, "S", "2"],
      ],
      { x: "size", bins: 2 },
    );
    expect(own.said).toBe(
      "Histogram of Size: Amount 9,007,199,254,740,995 in all, of values from 1 to 5.",
    );
  });

  it("says a sum past every double by its digits, and what is not drawn", async () => {
    const { said, description, notices } = await saidOf({ width: 2, origin: 0 }, [
      [0, "North", 1e308],
      [0, "South", 1e308],
    ]);
    expect(description).not.toContain("Infinity");
    expect(said).toMatch(
      /^Histogram of Size: Amount 2,?0[\d,]{300,} in all, in bins from 0 to 2\.$/,
    );
    expect(noticeTexts(notices)).toEqual([]);
    expect(description).toContain("Not drawn: 2 rows adding up to a total too large");
  });
});

describe("histogram of rows", () => {
  it("adds up a measure chosen for its height in each bin, where it counts rows by itself", async () => {
    // Most orders are of one item, while orders of many items bring in the most.
    const result = fixtures.rawOrders(60);
    const heights = async (settings: Record<string, string | number>) => {
      const drawn = await draw("histogram", result, settings);
      const read = readDrawing(render(drawn.drawing, result));
      return {
        drawn,
        bars: [...read.boxes].sort((a, b) => a.x0 - b.x0).map((bar) => bar.y1 - bar.y0),
      };
    };
    const counted = await heights({ x: "quantity", bins: 5 });
    const summed = await heights({ x: "quantity", value: "total", bins: 5 });
    expect(Math.max(...counted.bars)).toBe(counted.bars[0]);
    expect(Math.max(...summed.bars)).toBe(summed.bars.at(-1));
    expect(summed.drawn.settings).toMatchObject({ value: "total", yTitle: "Total" });
    expect(summed.drawn.issues).toEqual([]);
  });
});
