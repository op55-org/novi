import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { clickedValues } from "../../src/index.ts";
import { area } from "../../src/visualizations/area/definition.ts";
import { describeVisualization, GONE, namesOnly } from "../conformance.ts";
import { axisMap, type DrawingRead, readDrawing } from "../drawn.ts";
import { draw, itemClick, render, rowWhere } from "../helpers.ts";

describeVisualization(area, {
  fits: () => fixtures.revenueByMonthAndCategory(),
  misfits: { result: namesOnly, reason: /Needs a number/ },
  stored: { stack: "normalized" },
  resolvesTo: { stack: "normalized", series: "product__category" },
  gone: { series: GONE },
});

/** Whether any area runs from the first period's place to the last's. */
function bridges(read: DrawingRead): boolean {
  return read.polygons.some((polygon) => {
    const xs = polygon.points.map(([x]) => x);
    const width = polygon.plot.x1 - polygon.plot.x0;
    return Math.max(...xs) - Math.min(...xs) > width * 0.9;
  });
}

describe("areas across a month with no rows", () => {
  const result = fixtures.countsWithMissingMonth();
  const drawnAs = async (settings: Record<string, string>) =>
    readDrawing(render((await draw("area", result, settings)).drawing, result));

  for (const stack of ["none", "stacked", "normalized"]) {
    it(`leave a gap there when asked, ${stack === "none" ? "overlapping" : stack}`, async () => {
      expect(bridges(await drawnAs({ stack, missing: "gap" }))).toBe(false);
    });
  }

  it("connect across it when asked, stacked", async () => {
    expect(bridges(await drawnAs({ stack: "stacked", missing: "connect" }))).toBe(true);
  });

  it("drop to zero there when asked, stacked", async () => {
    expect(bridges(await drawnAs({ stack: "stacked", missing: "zero" }))).toBe(true);
  });
});

/** `(month, team, count)` rows, the months of 2026 by their number. */
const teams = (rows: readonly [number, string, number][]) => {
  const months = fixtures.periods({ year: 2026, month: 1 }, 12, "month");
  return fixtures.makeResult(
    [
      { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
      { name: "team", displayName: "Team", baseType: "string" },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    rows.map(([month, team, count]) => [months[month - 1] ?? null, team, count]),
  );
};

/** The polygons' extent at a place along x, within a pixel: the lowest and highest point. */
function extentAt(read: DrawingRead, x: number): [number, number] | undefined {
  const ys = read.polygons.flatMap((polygon) =>
    polygon.points.filter(([at]) => Math.abs(at - x) < 1).map(([, y]) => y),
  );
  return ys.length === 0 ? undefined : [Math.min(...ys), Math.max(...ys)];
}

describe("a stack of series that do not cover the same periods", () => {
  // A in January and March, B in February: every period has rows.
  const result = () =>
    teams([
      [1, "A", 100],
      [3, "A", 100],
      [2, "B", 100],
    ]);

  for (const missing of ["gap", "connect", "zero"]) {
    it(`draws each series as nothing where it has no row, and each row, leaving a ${missing}`, async () => {
      const shown = result();
      const drawn = await draw("area", shown, {
        series: "team",
        stack: "stacked",
        missing,
        yMin: 0,
      });
      expect(drawn.drawing.issues).toEqual([]);
      const read = readDrawing(render(drawn.drawing, shown));
      const plot = read.plots[0];
      if (!plot) throw new Error("no plot");
      // The axis ends at the stack's top, 100, and every period's stack reaches it.
      const ticks = read.labels.map((label) => label.text);
      expect(ticks).toContain("100");
      expect(ticks).not.toContain("200");
      const places = [
        ...new Set(read.polygons.flatMap((polygon) => polygon.points.map(([x]) => Math.round(x)))),
      ];
      expect(places).toHaveLength(3);
      for (const x of places) {
        const extent = extentAt(read, x);
        expect(extent?.[0]).toBeCloseTo(plot.y0, 0);
        expect(extent?.[1]).toBeCloseTo(plot.y1, 0);
      }
      for (const polygon of read.polygons) {
        for (const [, y] of polygon.points) {
          expect(y).toBeGreaterThanOrEqual(plot.y0 - 0.5);
          expect(y).toBeLessThanOrEqual(plot.y1 + 0.5);
        }
      }
    });
  }

  it("reads a click on a series' place where it has no row as its groupings, and a number of no group", async () => {
    const shown = result();
    const { drawing } = await draw("area", shown, { series: "team", stack: "stacked" });
    if (drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawing.marks.area;
    if (!info) throw new Error("no area");
    const row = rowWhere(info.table, {
      team: "B",
      month: fixtures.periods({ year: 2026, month: 1 }, 1, "month")[0] ?? 0,
    });
    expect(info.filled?.[row]).toBe(1);
    const values = clickedValues(itemClick(info.table, { markId: "area", row, groups: [] }), {
      result: shown,
      drawing,
    });
    expect(values.map((value) => value.column)).toEqual(["month", "team", "count"]);
    expect(values.at(-1)).toEqual({ column: "count", of: [], whole: true });
  });
});

describe("a stack's period alone between periods with no rows", () => {
  it("is drawn: a mark at each layer's top", async () => {
    // January, March, and May, nothing in February and April.
    const shown = teams([
      [1, "A", 10],
      [1, "B", 20],
      [3, "A", 30],
      [3, "B", 40],
      [5, "A", 10],
      [5, "B", 20],
    ]);
    const { drawing } = await draw("area", shown, { stack: "stacked", missing: "gap" });
    const read = readDrawing(render(drawing, shown));
    const plot = read.plots[0];
    if (!plot) throw new Error("no plot");
    const march = read.labels.find((label) => label.text === "Mar")?.x ?? Number.NaN;
    const marks = read.runs.filter((run) => run.points.every(([x]) => Math.abs(x - march) < 1));
    // One for each layer: A's top at 30, B's at 70.
    expect(marks).toHaveLength(2);
  });
});

describe("a stack of values of both signs", () => {
  // January: A below zero, B above; February: A above, B below.
  const signed = () =>
    teams([
      [1, "A", -10],
      [1, "B", 20],
      [2, "A", 30],
      [2, "B", -40],
    ]);

  /** Each polygon's lowest and highest value along the axis, by its ticks. */
  const spans = (read: DrawingRead): [number, number][] => {
    const map = axisMap(read, "left");
    if (map === undefined) throw new Error("no value axis");
    return read.polygons.map((polygon) => {
      const values = polygon.points.map(([, y]) => map(y));
      return [Math.round(Math.min(...values)), Math.round(Math.max(...values))];
    });
  };

  it("stacks them as bars are stacked: above zero up from it, below zero down", async () => {
    // C stands on B in January, and hangs from B in February.
    const shown = teams([
      [1, "A", -10],
      [1, "B", 20],
      [1, "C", 5],
      [2, "A", 30],
      [2, "B", -40],
      [2, "C", -5],
    ]);
    const drawn = await draw("area", shown, { series: "team", stack: "stacked" });
    expect(drawn.changed).toEqual([]);
    const read = readDrawing(render(drawn.drawing, shown));
    expect(spans(read).sort((a, b) => a[0] - b[0])).toEqual([
      [-45, 25],
      [-40, 20],
      [-10, 30],
    ]);
  });

  it("is stacked as it is when asked to 100%, and says so beside it", async () => {
    const shown = signed();
    const drawn = await draw("area", shown, { series: "team", stack: "normalized" });
    expect(drawn.changed.map((issue) => issue.message)).toEqual([
      "Stacking to 100% needs values of zero or more; the values are stacked as they are.",
    ]);
    const read = readDrawing(render(drawn.drawing, shown));
    expect(spans(read).sort((a, b) => a[0] - b[0])).toEqual([
      [-40, 20],
      [-10, 30],
    ]);
  });

  it("counts as cut off what is drawn past the ends, and only that", async () => {
    const shown = signed();
    const drawn = await draw("area", shown, {
      series: "team",
      stack: "stacked",
      yMin: -20,
      yMax: 40,
    });
    // B's February, at -40, passes the start; nothing else does.
    expect(drawn.drawing.issues?.map((issue) => [issue.reason, issue.rows])).toEqual([
      ["cut-off", 1],
    ]);
    const read = readDrawing(render(drawn.drawing, shown));
    const past = read.polygons.filter((polygon) =>
      polygon.points.some(([, y]) => y > polygon.plot.y1 + 0.5 || y < polygon.plot.y0 - 0.5),
    );
    expect(past).toHaveLength(1);
  });

  it("stacks values of one sign, below zero too", async () => {
    const shown = teams([
      [1, "A", -10],
      [1, "B", -20],
      [2, "A", -30],
      [2, "B", -5],
    ]);
    const drawn = await draw("area", shown, { series: "team", stack: "stacked" });
    expect(drawn.changed).toEqual([]);
    const read = readDrawing(render(drawn.drawing, shown));
    expect(spans(read).sort((a, b) => a[0] - b[0])).toEqual([
      [-35, -10],
      [-30, 0],
    ]);
  });
});

describe("an area's period alone between periods with no rows", () => {
  const MONTH = { name: "month", baseType: "datetime", unit: "month" } as const;
  const COUNT = {
    name: "count",
    baseType: "integer",
    kind: "aggregation",
    additive: true,
  } as const;
  const months = fixtures.periods({ year: 2026, month: 1 }, 5, "month");
  const result = () =>
    fixtures.makeResult(
      [MONTH, COUNT],
      [0, 2, 4].map((index) => [months[index] ?? 0, 10 + index]),
    );
  /** The centers of the round markers Herceg draws as arcs: "M52 101.9a3 3 0 1 1 6 0…". */
  const markers = (svg: string) =>
    [...svg.matchAll(/M(-?[\d.]+) (-?[\d.]+)a(\d+(?:\.\d+)?) \3 0 1 1 /g)].map((match) => ({
      x: Number(match[1]) + Number(match[3]),
      r: Number(match[3]),
    }));

  it("is a dot, as each value is, where dots are drawn", async () => {
    const shown = result();
    const drawn = await draw("area", shown);
    expect(drawn.settings).toMatchObject({ markers: true });
    const svg = render(drawn.drawing, shown);
    const march = readDrawing(svg).labels.find((label) => label.text === "Mar")?.x ?? Number.NaN;
    const dots = markers(svg);
    expect(dots).toHaveLength(3);
    expect(dots.filter((dot) => Math.abs(dot.x - march) < 1 && dot.r >= 3)).toHaveLength(1);
  });

  it("draws no dots on areas of several series unless asked: their edges show each value", async () => {
    const shown = teams([
      [1, "A", 10],
      [1, "B", 20],
      [2, "A", 30],
      [2, "B", 40],
      [3, "A", 10],
      [3, "B", 20],
    ]);
    const automatic = await draw("area", shown);
    expect(automatic.settings).toMatchObject({ stack: "stacked", markers: false });
    expect(markers(render(automatic.drawing, shown))).toEqual([]);
    const asked = await draw("area", shown, { markers: true });
    expect(markers(render(asked.drawing, shown))).toHaveLength(6);
  });

  it("draws no dots where they are turned off", async () => {
    const shown = result();
    const drawn = await draw("area", shown, { markers: false });
    expect(markers(render(drawn.drawing, shown))).toEqual([]);
  });
});
