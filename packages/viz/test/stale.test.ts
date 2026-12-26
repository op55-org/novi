import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { resolveSettings, resultStats, type StoredSettings, staleSettings } from "../src/index.ts";
import { draw, registry } from "./helpers.ts";

/**
 * A chart is never drawn as something it was not saved as: a column saved
 * for a part of it that the result no longer has is not filled with
 * another, and whatever else of its settings it cannot draw as set is
 * said beside the drawing.
 */

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("a chart whose saved column is gone", () => {
  it("names a missing SQL selection by its label and keeps the key only for repair", async () => {
    const key = `__novi_${"a".repeat(32)}_g1p1_${"b".repeat(32)}_amount`;
    for (const [column, label] of [
      [key, "amount"],
      [`orders__${key}`, "amount"],
      [`__novi_${"a".repeat(64)}`, "Missing column"],
    ] as const) {
      const error = await refusal(draw("line", fixtures.revenueByMonth(), { y: [column] }));
      expect(staleSettings(error)?.[0]?.column).toBe(column);
      expect(error).toMatchObject({ message: `Y axis: “${label}” is no longer in the results.` });
    }
  });

  it("is not drawn with another column under its title, and says which is gone", async () => {
    // Saved as bars of revenue titled Revenue; the results now hold orders only.
    const error = await refusal(
      draw("bar", fixtures.ordersByStatus(), { y: ["sum_total"], yTitle: "Revenue" }),
    );
    expect(staleSettings(error)).toEqual([
      { key: "y", label: "Y axis", column: "sum_total", savedName: "Revenue", reason: "gone" },
    ]);
    expect(error).toMatchObject({
      code: "unsupported",
      message: "Y axis: “Revenue” is no longer in the results.",
    });
  });

  it("names the column gone as the person saw it where the settings say, else as stored", async () => {
    const result = fixtures.ordersByStatus();
    const cases: [StoredSettings, string][] = [
      [{ y: ["sum_total"] }, "sum_total"],
      [{ y: ["sum_total"], columns: { sum_total: { title: "Revenue" } } }, "Revenue"],
      [{ y: ["sum_total"], seriesSettings: { sum_total: { title: "Sales" } } }, "Sales"],
      [{ y: ["sum_total"], yTitle: "Revenue ($)" }, "Revenue ($)"],
      // An axis title of two columns is no one column's name.
      [{ y: ["count", "sum_total"], yTitle: "Orders and revenue" }, "sum_total"],
      [{ y: ["sum_total"], columns: { sum_total: { title: " " } } }, "sum_total"],
    ];
    for (const [settings, name] of cases) {
      const error = await refusal(draw("line", result, settings));
      expect(error, JSON.stringify(settings)).toMatchObject({
        message: `Y axis: “${name}” is no longer in the results.`,
      });
    }
  });

  it("is not drawn as another comparison where one of its sides is gone, and says what is left", async () => {
    const team = {
      name: "team",
      displayName: "Team",
      baseType: "string",
      kind: "breakout",
    } as const;
    const year = { ...team, name: "year", displayName: "Year" };
    const amount = {
      name: "amount",
      displayName: "Amount",
      baseType: "integer",
      kind: "aggregation",
    } as const;
    const saved = { split: "year", value: "amount", swap: true, xTitle: "Sales 2026 to 2025" };
    const refused = async (result: ResultSet) => refusal(draw("change", result, saved));
    const oneYear = fixtures.makeResult(
      [team, year, amount],
      [
        ["A", "2026", 20],
        ["B", "2026", 5],
      ],
    );
    expect(await refused(oneYear)).toMatchObject({
      message: "Year is only “2026” in the results, and an arrow goes between two of its values.",
    });
    // A title of both its sides is the name of neither.
    const noYear = fixtures.makeResult(
      [team, { ...team, name: "region", displayName: "Region" }, amount],
      [
        ["A", "East", 20],
        ["A", "West", 5],
      ],
    );
    expect(await refused(noYear)).toMatchObject({
      message: "Compare: “year” is no longer in the results.",
    });
  });

  it("is not drawn without one of several columns it was saved with", async () => {
    const error = await refusal(
      draw("line", fixtures.revenueByMonth(), { y: ["sum_total", "refunds"] }),
    );
    expect(staleSettings(error)).toEqual([
      { key: "y", label: "Y axis", column: "refunds", reason: "gone" },
    ]);
  });

  it("is not drawn with a column that can no longer be used there", async () => {
    // Slices sized by a column that is now a grouping, not a measure.
    const error = await refusal(
      draw("pie", fixtures.revenueByCategory(), { value: "product__category" }),
    );
    expect(staleSettings(error)).toEqual([
      {
        key: "value",
        label: "Sized by",
        column: "product__category",
        columnLabel: "Product → Category",
        reason: "unfit",
      },
    ]);
    expect(error).toMatchObject({
      message: "Sized by: Product → Category can no longer be used there.",
    });
  });

  it("is not drawn with one column chosen for two parts that may not share it", async () => {
    // Saved with the bars along teams and split by teams, which a picker no longer offers.
    const result = fixtures.averageByTeamAndRegion();
    const error = await refusal(draw("bar", result, { x: "team", series: "team" }));
    expect(staleSettings(error)).toEqual([
      {
        key: "series",
        label: "Split by",
        column: "team",
        columnLabel: "Team",
        reason: "unfit",
        otherLabel: "X axis",
      },
    ]);
    expect(error).toMatchObject({ message: "Split by and X axis cannot both be Team." });
    const implementation = await registry.load("bar");
    const { issues } = resolveSettings(implementation, result.columns, resultStats(result), {
      x: "team",
      series: "team",
    });
    expect(issues.map((issue) => issue.message)).toEqual([
      "Split by and X axis cannot both be Team.",
    ]);
  });

  it("moves a column chosen automatically off one a person chose for a part beside it", async () => {
    // Rows of the teams: the columns, chosen automatically as the teams, take the regions.
    const result = fixtures.averageByTeamAndRegion();
    const implementation = await registry.load("heatmap");
    const stats = resultStats(result);
    const automatic = resolveSettings(implementation, result.columns, stats, {});
    expect(automatic.settings).toMatchObject({ x: "team", y: "region" });
    const swapped = resolveSettings(implementation, result.columns, stats, { y: "team" });
    expect(swapped.settings).toMatchObject({ x: "region", y: "team" });
    expect(swapped.issues).toEqual([]);
  });

  it("keeps a title and a format saved for a column with that column", async () => {
    const drawn = await draw("bar", fixtures.ordersByStatus(), {
      columns: { sum_total: { title: "Revenue" } },
    });
    // The title was for a column that is gone: it names nothing drawn.
    expect(JSON.stringify(drawn.drawing)).not.toContain("Revenue");
    expect(drawn.issues).toContainEqual(
      expect.objectContaining({ key: "columns", column: "sum_total", reason: "dropped" }),
    );
    expect(drawn.changed).toEqual([]);
  });

  it("says beside the drawing what it draws otherwise than set", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), { yScale: "log" });
    expect(drawn.changed).toEqual([
      {
        key: "yScale",
        message: "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
        source: "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
      },
    ]);
  });

  it("is drawn as saved while its columns are there", async () => {
    const drawn = await draw("bar", fixtures.revenueByCategory(), {
      y: ["sum_total"],
      yTitle: "Revenue",
    });
    expect(drawn.changed).toEqual([]);
    expect(drawn.drawing.kind).toBe("chart");
  });
});

/**
 * The reviewer's rows, two points each of a team and of a region, the team
 * of one named as the region of the other; and a third, so a grouping of
 * two values colors the points when none is chosen.
 */
const teamsAndRegions = (team = "team") =>
  fixtures.makeResult(
    [
      { name: "x", displayName: "X", baseType: "integer", kind: "aggregation" },
      { name: "y", displayName: "Y", baseType: "integer", kind: "aggregation" },
      { name: team, displayName: "Team", baseType: "string" },
      { name: "region", displayName: "Region", baseType: "string" },
    ],
    [
      [1, 10, "A", "B"],
      [2, 20, "B", "A"],
      [3, 30, "A", "A"],
    ],
  );

/** A result with one column renamed: the column it had is gone. */
const without = (result: ResultSet, column: string): ResultSet => ({
  ...result,
  runId: `${result.runId}-without-${column}`,
  columns: result.columns.map((entry) =>
    entry.name === column ? { ...entry, name: `${column}_now`, displayName: "Now" } : entry,
  ),
});

const ALPHA = { A: { title: "Team Alpha", color: "#e0464f" } };

describe("what is set for each series", () => {
  const seriesOf = async (settings: StoredSettings, result = teamsAndRegions()) => {
    const { drawing } = await draw("scatter", result, settings);
    if (drawing.kind !== "chart") throw new Error("not a chart");
    return drawing.series.map(({ key, label, color }) => ({ key, label, color }));
  };
  const alpha = { key: "A", label: "Team Alpha", color: "#e0464f" };

  it("is the series' of the column it was set for", async () => {
    expect(await seriesOf({ color: "team", seriesSettings: ALPHA })).toContainEqual(alpha);
  });

  it("is not read where that column is drawn no longer, and the chart says which is gone", async () => {
    const result = without(teamsAndRegions(), "team");
    const stored = { color: "team", seriesSettings: ALPHA };
    const resolved = resolveSettings(
      await registry.load("scatter"),
      result.columns,
      resultStats(result),
      stored,
    ).settings as { color: string | null; seriesSettings: object };
    // Another column colors the points in its place, with nothing set for its A.
    expect(resolved.color).toBe("team_now");
    expect(resolved.seriesSettings).toEqual({});
    const error = await refusal(draw("scatter", result, stored));
    expect(staleSettings(error)?.map((entry) => entry.column)).toEqual(["team"]);
  });

  it("saved before series kept their column, is the stored column's, else the one drawn", async () => {
    expect(await seriesOf({ color: "region", seriesSettings: ALPHA })).toContainEqual(alpha);
    // Nothing stored for the color: the team colors the points, and its A is named.
    expect(await seriesOf({ seriesSettings: ALPHA })).toContainEqual(alpha);
  });

  it("where the series are measures, is each measure's, through choosing again", async () => {
    // Saved as two lines, one named Revenue; the results no longer hold it.
    const saved = {
      y: ["sum_total", "count"],
      seriesSettings: { sum_total: { title: "Revenue" } },
    };
    const result = without(fixtures.revenueByMonth(), "sum_total");
    const error = await refusal(draw("line", result, saved));
    expect(error).toMatchObject({ message: "Y axis: “Revenue” is no longer in the results." });
    // Chosen again: the measure in its place is not drawn under its name.
    const again = await draw("line", result, { ...saved, y: ["avg_total", "count"] });
    if (again.drawing.kind !== "chart") throw new Error("not a chart");
    expect(again.drawing.series.map((entry) => entry.label)).toEqual(["Average of Total", "Count"]);
  });
});
