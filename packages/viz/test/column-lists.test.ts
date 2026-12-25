import type { Json, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import { makeResult } from "../src/fixtures.ts";
import { noticeTexts, SettingsReader } from "../src/index.ts";
import { draw } from "./helpers.ts";

/** Sales by names at five levels, each level's title apart from its name. */
const levels = (): ResultSet =>
  makeResult(
    [
      ...["a", "b", "c", "d", "e"].map((name) => ({
        name,
        displayName: `Level ${name.toUpperCase()}`,
        baseType: "string" as const,
      })),
      {
        name: "sales",
        displayName: "Sales",
        baseType: "float" as const,
        kind: "aggregation" as const,
        additive: true,
      },
    ],
    [
      ["A1", "B1", "C1", "D1", "E1", 5],
      ["A2", "B2", "C2", "D2", "E2", 8],
    ],
  );

describe("a stored list of columns", () => {
  const read = (stored: Json, min = 1, max = Number.POSITIVE_INFINITY) => {
    const reader = new SettingsReader(levels().columns, { path: stored });
    const accept = (column: { baseType: string }) => column.baseType === "string";
    const kept = reader.columnList("path", accept, () => ["a", "b", "c"], min, max);
    return { kept, issues: reader.issues.map(({ column, reason }) => [column, reason]) };
  };

  it("is taken as it is where it fits", () => {
    expect(read(["b", "a"])).toEqual({ kept: ["b", "a"], issues: [] });
    expect(read(null)).toEqual({ kept: ["a", "b", "c"], issues: [] });
    expect(read([])).toEqual({ kept: ["a", "b", "c"], issues: [] });
  });

  it("says a column it holds twice, and each past the most the chart takes", () => {
    expect(read(["a", "b", "a", "a"])).toEqual({ kept: ["a", "b"], issues: [["a", "unmet"]] });
    expect(read(["a", "b", "c", "d"], 1, 2)).toEqual({
      kept: ["a", "b"],
      issues: [
        ["c", "unmet"],
        ["d", "unmet"],
      ],
    });
  });

  it("says that it holds too few where others are drawn in its place", () => {
    expect(read(["b"], 2)).toEqual({ kept: ["a", "b", "c"], issues: [[undefined, "unmet"]] });
    // A column gone, or one that does not fit, is said already.
    expect(read(["b", "gone"], 2).issues).toEqual([["gone", "gone"]]);
  });
});

describe("a drawing of a stored list of columns", () => {
  const said = async (type: string, settings: Record<string, Json>) => {
    const drawn = await draw(type, levels(), settings);
    return {
      drawn: drawn.settings as Record<string, unknown>,
      notices: noticeTexts(drawn.notices),
    };
  };

  it("says what it did not take of it beside the drawing", async () => {
    expect(await said("tree", { path: ["a", "a"] })).toMatchObject({
      drawn: { path: ["a", "b", "c", "d"] },
      notices: [
        "Groups, outermost first: Level A is chosen twice and used once.",
        "Groups, outermost first: at least 2 are needed; those that fit are drawn.",
      ],
    });
    expect(await said("tree", { path: ["a", "b", "c", "d", "e"] })).toMatchObject({
      drawn: { path: ["a", "b", "c", "d"] },
      notices: ["Groups, outermost first: Level E is left out; no more than 4 can be used."],
    });
    expect(await said("sunburst", { path: ["e", "d", "c", "b"] })).toMatchObject({
      drawn: { path: ["e", "d", "c"] },
      notices: ["Groups, outermost first: Level B is left out; no more than 3 can be used."],
    });
  });

  it("says nothing of a table's own order and hidden columns, which keep the rest", async () => {
    const { notices } = await said("table", { order: ["b", "a"], hidden: ["e"] });
    expect(notices).toEqual([]);
  });
});
