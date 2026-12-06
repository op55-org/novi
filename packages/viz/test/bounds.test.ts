import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import type { DrawingIssue, StoredSettings } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, render } from "./helpers.ts";

/**
 * Ends a person sets for a value axis: an end left open comes from what
 * is drawn, an end the scale cannot have is not used and is said, and what
 * an end cuts off is counted in the same words wherever a visualization
 * takes ends.
 */

const CUT = "1 row goes past the ends set for the axis and is cut off.";

const cutOff = (issues: readonly DrawingIssue[] | undefined) =>
  (issues ?? []).filter((issue) => issue.reason === "cut-off").map((issue) => issue.message);

/** `(x, y)`: (1, 10), (2, 100), (3, 20). */
const points = () =>
  fixtures.makeResult(
    [
      { name: "x", displayName: "X", baseType: "float", kind: "aggregation" },
      { name: "y", displayName: "Y", baseType: "float", kind: "aggregation" },
    ],
    [
      [1, 10],
      [2, 100],
      [3, 20],
    ],
  );

/** Counts by month: 10, 100, 1,000. */
const counts = () => {
  const [jan, feb, mar] = fixtures.periods({ year: 2026, month: 1 }, 3, "month");
  return fixtures.makeResult(
    [
      { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
      { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
    ],
    [
      [jan ?? null, 10],
      [feb ?? null, 100],
      [mar ?? null, 1000],
    ],
  );
};

describe("a scatter's ends", () => {
  it("count the points they cut off", async () => {
    const settled: StoredSettings[] = [{ yMin: 0, yMax: 25 }, { yMax: 25 }];
    for (const settings of settled) {
      const result = points();
      const drawn = await draw("scatter", result, settings);
      expect(cutOff(drawn.drawing.issues), JSON.stringify(settings)).toEqual([CUT]);
      expect(readDrawing(render(drawn.drawing, result)).dots).toHaveLength(2);
    }
  });

  it("take the end left open from the points", async () => {
    const drawn = await draw("scatter", points(), { yMin: 5 });
    expect(drawn.drawing.kind === "chart" && drawn.drawing.options.y?.domain).toEqual([5, 100]);
    expect(cutOff(drawn.drawing.issues)).toEqual([]);
  });
});

describe("a dial's ends", () => {
  it("count the value they cut off, as the dial's", async () => {
    const drawn = await draw("gauge", fixtures.totalRevenue(), { min: 0, max: 1000 });
    expect(cutOff(drawn.drawing.issues)).toEqual([
      "1 row goes past the ends set for the dial and is cut off.",
    ]);
  });
});

describe("a logarithmic axis", () => {
  it("draws with only its end set, taking its start from the values above zero", async () => {
    const result = counts();
    const drawn = await draw("line", result, { yScale: "log", yMax: 500 });
    expect(drawn.drawing.kind === "chart" && drawn.drawing.options.y?.domain).toEqual([10, 500]);
    expect(cutOff(drawn.drawing.issues)).toEqual([CUT]);
    expect(() => render(drawn.drawing, result)).not.toThrow();
  });

  it("does not use an end at zero or below, and says so", async () => {
    for (const [settings, said] of [
      [{ yMin: 0 }, "A logarithmic axis starts above zero; the axis starts where the values do."],
      [
        { yMin: -5, yMax: 100 },
        "A logarithmic axis starts above zero; the axis starts where the values do.",
      ],
      [{ yMax: -1 }, "A logarithmic axis ends above zero; the axis ends where the values do."],
    ] as const) {
      const result = counts();
      const drawn = await draw("line", result, { yScale: "log", ...settings });
      expect(drawn.changed.map((issue) => issue.message)).toEqual([said]);
      expect(() => render(drawn.drawing, result)).not.toThrow();
    }
  });
});

describe("ends that do not rise", () => {
  it("are not used, and the chart says so", async () => {
    for (const type of ["line", "bar", "scatter"]) {
      const result = type === "scatter" ? points() : counts();
      const drawn = await draw(type, result, { yMin: 100, yMax: 50 });
      expect(
        drawn.changed.map((issue) => issue.message),
        type,
      ).toEqual(["The axis must end above where it starts; its ends are chosen from the values."]);
      expect(cutOff(drawn.drawing.issues)).toEqual([]);
    }
  });

  it("with one set past every value, cut every row off and draw", async () => {
    const result = counts();
    const drawn = await draw("bar", result, { yMin: 5000 });
    const domain = drawn.drawing.kind === "chart" ? drawn.drawing.options.y?.domain : undefined;
    expect(domain).toEqual([5000, 10000]);
    expect(drawn.drawing.issues?.map((issue) => issue.rows)).toEqual([3]);
    expect(() => render(drawn.drawing, result)).not.toThrow();
  });
});

describe("a row the axis cannot place", () => {
  it("is left out, not counted again as cut off, and does not stretch the axis", async () => {
    const [jan, feb] = fixtures.periods({ year: 2026, month: 1 }, 2, "month");
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "count", displayName: "Count", baseType: "integer", kind: "aggregation" },
      ],
      [
        [jan ?? null, 3],
        [null, 50],
        [feb ?? null, 9],
      ],
    );
    for (const type of ["line", "bar"]) {
      const cut = await draw(type, result, { yMax: 6 });
      // Only February's 9 passes 6: the row without a month is not drawn at all.
      expect(cutOff(cut.drawing.issues), type).toEqual([CUT]);
      const open = await draw(type, result, {});
      const axis = open.drawing.kind === "chart" ? readDrawing(render(open.drawing, result)) : null;
      const ticks = (axis?.labels ?? []).map((label) => Number(label.text)).filter(Number.isFinite);
      expect(Math.max(...ticks), type).toBeLessThan(50);
    }
  });
});
