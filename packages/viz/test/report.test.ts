import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { drawWith, resultStats, type StoredSettings, staleSettings } from "../src/index.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { NOTICES } from "./notices.ts";

/**
 * Herceg leaves nothing out of a Novi drawing: every row a chart cannot
 * draw (no number where one is placed, a negative size, a cycle) Novi
 * leaves out itself, counts, and says, so what Herceg reports it left out
 * (`renderToSVG` with `report: true`) is empty for every mark. Drawn over
 * every fixture with each variation, and every case of the table of
 * notices, which holds the rows that are left out.
 *
 * One thing Herceg reports is Novi's own: a missing measure where a chart
 * draws it as a gap or an empty place, never zero and never a row left
 * out, and an infinite one, which Novi counts while the row's other
 * measures are drawn ("Missing values" in docs/architecture.md).
 */

/** Visualizations that draw a missing measure as a gap or an empty place: a line's break, a bar's band, a cell, a vertex. */
const GAPS = new Set(["line", "area", "bar", "row", "combo", "trend", "heatmap", "radar"]);

/** A result of months with one month's measure missing. */
function withGap(): ResultSet {
  const [jan = 0, feb = 0, mar = 0] = fixtures.periods({ year: 2026, month: 1 }, 3, "month");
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
    [
      [jan, "A", 1],
      [feb, "A", null],
      [mar, "A", 3],
      [jan, "B", 2],
      [feb, "B", 4],
      [mar, "B", 5],
    ],
  );
}

/** The results and settings each visualization is drawn with here. */
function cases(type: string, variations: (result: ResultSet) => StoredSettings[]) {
  const out: { name: string; result: ResultSet; settings: StoredSettings }[] = [];
  for (const { name, result } of [...fixtureResults(), { name: "withGap", result: withGap() }]) {
    for (const settings of [{}, ...variations(result)]) out.push({ name, result, settings });
  }
  for (const entry of NOTICES) {
    if (entry.type === type)
      out.push({ name: entry.source, result: entry.result(), settings: entry.settings });
  }
  return out;
}

describe("what Herceg leaves out of a drawing", () => {
  for (const definition of registry.list()) {
    it(`${definition.id}: nothing`, async () => {
      const implementation = await definition.load();
      const faults = new Set<string>();
      const variations = (result: ResultSet) =>
        implementation.variations?.(result.columns, resultStats(result)) ?? [];
      for (const { name, result, settings } of cases(definition.id, variations)) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        let drawing: ReturnType<typeof drawWith>["drawing"];
        try {
          drawing = drawWith(
            implementation,
            definition.id,
            result,
            settings,
            staticContext(),
            stats,
          ).drawing;
        } catch (error) {
          if (staleSettings(error) !== undefined) continue;
          if (error instanceof Error && "code" in error && error.code === "unsupported") continue;
          throw error;
        }
        if (drawing.kind !== "chart") continue;
        const { reports } = renderToSVG(
          { ...drawing.options, width: 640, height: 360 },
          { report: true },
        );
        for (const report of reports) {
          for (const mark of report.marks) {
            for (const omission of mark.omissions) {
              const field = result.columns.find((column) => column.name === omission.field);
              const gap =
                GAPS.has(definition.id) &&
                omission.reason === "missing-value" &&
                field?.role === "measure";
              if (gap) continue;
              faults.add(
                `${name} ${JSON.stringify(settings)}: ${mark.mark} left out ${omission.count} ${omission.unit}s, ${omission.reason}${omission.field ? ` of ${omission.field}` : ""}`,
              );
            }
          }
        }
      }
      expect([...faults]).toEqual([]);
    }, 120_000);
  }
});
