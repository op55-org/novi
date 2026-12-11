import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import type { ChartDrawing, StoredSettings } from "../src/index.ts";
import { axisMap, readDrawing } from "./drawn.ts";
import { faultsOf } from "./every.ts";
import { draw, registry } from "./helpers.ts";

/**
 * Which axis each measure of a line or a combined chart stands on, where
 * no one chose (`withAxes`): one axis, unless the measures fall into two
 * groups whose largest values differ ten times or more, the smaller then
 * on the right.
 */

/** Months with a measure for each of `peaks`, each rising to its peak. */
function measures(peaks: readonly number[], series = false) {
  const names = peaks.map((_, index) => `m${index + 1}`);
  const months = [0, 1, 2, 3].map((month) => Date.UTC(2025, month, 1));
  const rows = (series ? ["North", "South"] : [null]).flatMap((region) =>
    months.map((month, at) => [
      month,
      ...(region === null ? [] : [region]),
      ...peaks.map((peak) => (peak * (at + 1)) / months.length),
    ]),
  );
  return fixtures.makeResult(
    [
      { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
      ...(series ? [{ name: "region", displayName: "Region", baseType: "string" as const }] : []),
      ...names.map((name) => ({
        name,
        displayName: name.toUpperCase(),
        baseType: "float" as const,
        kind: "aggregation" as const,
      })),
    ],
    rows,
  );
}

async function rightOf(type: string, peaks: readonly number[], stored: StoredSettings = {}) {
  const drawn = await draw(type, measures(peaks), stored);
  const settings = drawn.settings as { seriesSettings: Record<string, { axis?: string }> };
  return Object.entries(settings.seriesSettings)
    .filter(([, own]) => own.axis === "right")
    .map(([name]) => name);
}

describe("a second axis chosen for measures of sizes far apart", () => {
  for (const type of ["line", "combo"]) {
    it(`${type}: nine times apart share one axis; eleven times apart, the smaller goes right`, async () => {
      expect(await rightOf(type, [900, 100])).toEqual([]);
      expect(await rightOf(type, [1100, 100])).toEqual(["m2"]);
      expect(await rightOf(type, [100, 1100])).toEqual(["m1"]);
    });

    it(`${type}: three measures in two groups take two axes, and in three groups one`, async () => {
      expect(await rightOf(type, [1000, 50, 900])).toEqual(["m2"]);
      expect(await rightOf(type, [40, 50, 900])).toEqual(["m1", "m2"]);
      expect(await rightOf(type, [10, 100, 1000])).toEqual([]);
    });

    it(`${type}: an axis a person chose for any measure is kept, and none is chosen for the others`, async () => {
      expect(
        await rightOf(type, [1100, 100], { seriesSettings: { m1: { axis: "left" } } }),
      ).toEqual([]);
      expect(
        await rightOf(type, [1100, 100, 90], { seriesSettings: { m3: { axis: "right" } } }),
      ).toEqual(["m3"]);
    });
  }

  it("line: a logarithmic axis takes sizes far apart on one axis", async () => {
    expect(await rightOf("line", [1100, 100], { yScale: "log" })).toEqual([]);
  });

  it("line: pairs of measures and a grouping's values share one axis", async () => {
    const drawn = await draw("line", measures([1100, 100], true));
    const drawing = drawn.drawing as ChartDrawing;
    expect(drawing.options.yRight).toBeUndefined();
    expect(drawing.options.marks).toHaveLength(1);
  });

  it("line: measures on two axes are drawn as the suite holds them, each axis named by its measure", async () => {
    const result = measures([1100, 100]);
    const line = await registry.load("line");
    expect(faultsOf(line, "line", result, {})).toEqual([]);
    const drawing = (await draw("line", result)).drawing as ChartDrawing;
    expect(drawing.options.yRight).toHaveProperty("title", "M2");
    expect(drawing.options.y).toHaveProperty("title", "M1");
  });
});

/**
 * What each value axis of a chart of `peaks` spans, read from the ticks it
 * writes at the plot's ends; `right` is undefined for a chart of one axis.
 */
async function spans(
  type: string,
  peaks: readonly number[] | ResultSet,
  stored: StoredSettings = {},
) {
  const result = "columns" in peaks ? peaks : measures(peaks);
  const drawing = (await draw(type, result, stored)).drawing as ChartDrawing;
  const read = readDrawing(renderToSVG({ ...drawing.options, width: 640, height: 360 }));
  const plot = read.plots[0];
  const span = (side: "left" | "right") => {
    const map = axisMap(read, side);
    if (map === undefined || plot === undefined) return undefined;
    return [map(plot.y1), map(plot.y0)].map((value) => Number(value.toPrecision(6)));
  };
  return { left: span("left"), right: span("right") };
}

describe("two value axes", () => {
  const throughZero = (span: number[] | undefined) =>
    span !== undefined && (span[0] ?? 1) <= 0 && (span[1] ?? -1) >= 0;

  for (const type of ["line", "combo"]) {
    it(`${type}: each runs through zero, where sizes far apart take two`, async () => {
      // Nine times apart: one axis, its own extent.
      expect((await spans(type, [900, 100])).right).toBeUndefined();
      for (const peaks of [
        [1100, 100],
        [-1100, -100],
        [1000, 50, 900],
      ]) {
        const { left, right } = await spans(type, peaks);
        expect([peaks, throughZero(left), throughZero(right)]).toEqual([peaks, true, true]);
      }
    });

    it(`${type}: each runs through zero where a person put a measure on the right`, async () => {
      const { left, right } = await spans(type, [1100, 100, 90], {
        seriesSettings: { m3: { axis: "right" } },
      });
      expect([throughZero(left), throughZero(right)]).toEqual([true, true]);
    });

    it(`${type}: the left keeps a range a person set; the right runs through zero`, async () => {
      const { left, right } = await spans(type, [1100, 100], { yMin: 150 });
      // To within a pixel, read from its ticks.
      expect(Math.abs((left?.[0] ?? 0) - 150)).toBeLessThan(1);
      expect(throughZero(right)).toBe(true);
    });
  }

  it("combo: bars from 100 to 110 beside a line from 10 to 11 stand on two axes through zero", async () => {
    const months = [0, 1].map((month) => Date.UTC(2025, month, 1));
    const result = fixtures.makeResult(
      [
        { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
        { name: "m1", displayName: "M1", baseType: "float", kind: "aggregation" },
        { name: "m2", displayName: "M2", baseType: "float", kind: "aggregation" },
      ],
      months.map((month, at) => [month, 100 + at * 10, 10 + at]),
    );
    const { left, right } = await spans("combo", result, {
      seriesSettings: { m1: { display: "bar" }, m2: { display: "line" } },
    });
    expect([throughZero(left), throughZero(right)]).toEqual([true, true]);
  });

  it("combo: the right runs through zero for bars and lines alike", async () => {
    for (const display of ["bar", "line"]) {
      const { left, right } = await spans("combo", [1100, 100], {
        seriesSettings: { m1: { display: "line" }, m2: { display } },
      });
      expect([display, throughZero(left), throughZero(right)]).toEqual([display, true, true]);
    }
  });

  it("line: one axis, logarithmic or with a measure of none, keeps its own extent", async () => {
    expect((await spans("line", [1100, 100], { yScale: "log" })).right).toBeUndefined();
    expect((await spans("line", [1100, 0])).right).toBeUndefined();
  });
});
