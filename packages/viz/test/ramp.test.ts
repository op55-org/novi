import type { ResultSet } from "@novi/core";
import { estimateText } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { chartToSVG, noticeTexts } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, staticContext } from "./helpers.ts";

const TOTAL = {
  name: "total",
  displayName: "Average of the order total before tax",
  baseType: "decimal",
  kind: "aggregation",
  additive: false,
} as const;

const byDay = () =>
  fixtures.makeResult(
    [{ name: "day", displayName: "Day", baseType: "date", unit: "day" }, TOTAL],
    Array.from({ length: 60 }, (_, index) => [Date.UTC(2026, 0, 1 + index), 1200.5 + index * 1000]),
  );

const byCountry = () =>
  fixtures.makeResult(
    [{ name: "country", displayName: "Country", baseType: "string" }, TOTAL],
    [
      ["DE", 1200.5],
      ["ES", 30_100],
      ["FR", 60_200.5],
    ],
  );

const REVENUE = {
  name: "revenue",
  displayName: "Revenue before tax",
  baseType: "decimal",
  kind: "aggregation",
  additive: true,
} as const;

/** Three rows share one cell, whose sum is past every row's own value. */
const byTeamAndRegion = () =>
  fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string" },
      { name: "region", displayName: "Region", baseType: "string" },
      REVENUE,
    ],
    [
      ["A", "East", 20_000.5],
      ["A", "East", 20_100],
      ["A", "East", 20_100],
      ["A", "West", 1200.5],
      ["B", "East", 30_100],
      ["B", "West", null],
    ],
  );

/** The words a drawing writes, each with the pixels it takes across. */
async function written(type: string, result: ResultSet, width: number, height: number) {
  const { drawing } = await draw(type, result, {}, { ...staticContext(), width, height });
  if (drawing.kind !== "chart") throw new Error("not a chart");
  return readDrawing(chartToSVG(drawing, { width, height })).writings.map(({ text, x, anchor }) => {
    const wide = estimateText(text, "12px sans-serif");
    const from = anchor === "middle" ? x - wide / 2 : anchor === "end" ? x - wide : x;
    return { text, from, to: from + wide };
  });
}

/** The key of a ramp's colors, on a card as on a page: both its ends are written inside the drawing. */
describe("the key of a color ramp", () => {
  for (const [type, result, title] of [
    ["calendar", byDay(), TOTAL.displayName],
    ["countries", byCountry(), TOTAL.displayName],
    ["heatmap", byTeamAndRegion(), REVENUE.displayName],
  ] as const) {
    for (const [width, height] of [
      [240, 160],
      [358, 300],
      [960, 540],
    ] as const) {
      it(`writes both ends of a ${type}'s inside ${width} by ${height}`, async () => {
        const words = await written(type, result, width, height);
        for (const end of ["1,200.5", "60,200.5"]) {
          const own = words.find(({ text }) => text === end);
          expect(own, end).toBeDefined();
          expect(own?.from).toBeGreaterThanOrEqual(0);
          expect(own?.to).toBeLessThanOrEqual(width);
        }
      });
    }

    // The least a dashboard's card may be made: what is colored keeps the room.
    for (const [width, height] of [
      [125, 62],
      [125, 90],
      [458, 62],
    ] as const) {
      it(`gives its room to the ${type}, and says so, on ${width} by ${height}`, async () => {
        const context = { ...staticContext(), width, height };
        const { drawing, notices } = await draw(type, result, {}, context);
        if (drawing.kind !== "chart") throw new Error("not a chart");
        const read = readDrawing(chartToSVG(drawing, { width, height }));
        expect(read.ramps).toEqual([]);
        const [plot] = read.plots;
        expect((plot?.y1 ?? 0) - (plot?.y0 ?? 0)).toBeGreaterThanOrEqual(26);
        expect(noticeTexts(notices)).toContain(
          `Color shows ${title}. There is no room for its key.`,
        );
      });
    }

    it(`counts each line of the name in a ${type}'s key`, async () => {
      const named = {
        ...result,
        columns: result.columns.map((column) => ({
          ...column,
          displayName: column.displayName === title ? "Sales\nRevenue" : column.displayName,
        })),
      };
      for (const [width, height] of [
        [125, 127],
        [240, 109],
      ] as const) {
        const { drawing, notices } = await draw(
          type,
          named,
          {},
          { ...staticContext(), width, height },
        );
        if (drawing.kind !== "chart") throw new Error("not a chart");
        expect(readDrawing(chartToSVG(drawing, { width, height })).ramps).toEqual([]);
        expect(noticeTexts(notices).join()).toContain("There is no room for its key.");
      }
    });

    it(`names the measure of a ${type} wherever its key is drawn`, async () => {
      for (const [width, height] of [
        [960, 540],
        [240, 160],
        [125, 160],
      ] as const) {
        const words = await written(type, result, width, height);
        const lines = words.map(({ text }) => text.replace("…", "")).filter((text) => text !== "");
        expect(
          lines.some((line) => title.startsWith(line)),
          `${width}`,
        ).toBe(true);
      }
    });
  }
});
