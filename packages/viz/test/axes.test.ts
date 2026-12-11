import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import type { ChartDrawing, StoredSettings } from "../src/index.ts";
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
