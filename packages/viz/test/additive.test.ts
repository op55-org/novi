import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { NEEDS_ADDITIVE, resultStats } from "../src/index.ts";
import { draw, registry } from "./helpers.ts";

/**
 * A visualization adds, takes shares, stacks to a whole, gathers groups
 * into "Other", or totals only measures that add up (sums and counts).
 * Each case is a result such a visualization fits, and the same result
 * with its measures as averages, which it must not fit. A funnel compares
 * each step with the first and adds none up, so it fits averages too.
 */

/** The result with every aggregation an average: the same numbers, which no longer add up. */
function asAverages(result: ResultSet): ResultSet {
  return {
    ...result,
    runId: `${result.runId}-averages`,
    columns: result.columns.map((column) =>
      column.kind === "aggregation" ? { ...column, additive: false } : column,
    ),
  };
}

const ADDS_UP: { type: string; result: () => ResultSet }[] = [
  { type: "pie", result: fixtures.revenueByCategory },
  { type: "treemap", result: fixtures.revenueByProduct },
  { type: "sunburst", result: fixtures.revenueByProduct },
  { type: "sankey", result: fixtures.ordersByChannelAndCategory },
  { type: "histogram", result: fixtures.ordersByTotalBins },
];

describe("what adds a measure up fits only measures that add up", () => {
  for (const { type, result } of ADDS_UP) {
    it(`${type} fits counts and sums, not averages`, () => {
      const definition = registry.get(type);
      if (!definition) throw new Error(`no ${type}`);
      const sums = result();
      expect(definition.suitability(sums.columns, resultStats(sums)).fits).toBe(true);
      const averages = asAverages(sums);
      expect(definition.suitability(averages.columns, resultStats(averages))).toEqual({
        fits: false,
        reason: NEEDS_ADDITIVE,
      });
    });

    it(`${type} refuses to draw averages when chosen anyway`, async () => {
      await expect(draw(type, asAverages(result()))).rejects.toThrow();
    });
  }

  it("never chooses a part of a whole for averages automatically", () => {
    const result = fixtures.averageByTeam();
    const stats = resultStats(result);
    const parts = registry
      .list()
      .filter((definition) => definition.group.id === "part-of-whole")
      .map((definition) => definition.id);
    expect(parts).toEqual(["pie", "funnel", "treemap", "sunburst"]);
    expect(parts).not.toContain(registry.automatic(result.columns, stats));
    for (const id of parts.filter((part) => part !== "funnel")) {
      expect(registry.get(id)?.suitability(result.columns, stats)).toEqual({
        fits: false,
        reason: NEEDS_ADDITIVE,
      });
    }
  });

  it("draws a funnel of averages: its steps are compared, never added", async () => {
    const result = asAverages(fixtures.checkoutFunnel());
    expect(registry.get("funnel")?.suitability(result.columns, resultStats(result)).fits).toBe(
      true,
    );
    await expect(draw("funnel", result)).resolves.toMatchObject({ notices: [] });
  });

  it("does not stack averages by default", async () => {
    const drawn = await draw("area", asAverages(fixtures.revenueByMonthAndCategory()));
    expect(drawn.settings).toMatchObject({ stack: "none" });
    expect(drawn.issues).toEqual([]);
  });

  for (const [type, place] of [
    ["bar", "side by side"],
    ["area", "overlapping"],
  ] as const) {
    for (const stack of ["stacked", "normalized"]) {
      it(`draws averages stored as ${stack} ${type}s ${place}, and says so`, async () => {
        const result = asAverages(fixtures.revenueByMonthAndCategory());
        const drawn = await draw(type, result, { stack });
        expect(drawn.settings).toMatchObject({ stack: "none" });
        expect(drawn.issues).toContainEqual(
          expect.objectContaining({
            key: "stack",
            column: "sum_total",
            message: `Stacking adds values up, and Sum of Total does not add up; the values are drawn ${place}.`,
          }),
        );
      });
    }
  }
});
