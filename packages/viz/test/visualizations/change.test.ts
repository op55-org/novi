import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  chartToSVG,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
  type VizContext,
} from "../../src/index.ts";
import { paletteColor } from "../../src/theme.ts";
import { change } from "../../src/visualizations/change/definition.ts";
import { revenueByYear } from "../../src/visualizations/change/example.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, itemClick, registry, staticContext } from "../helpers.ts";

const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
const number = (name: string, displayName: string, more: Partial<fixtures.ColumnSpec> = {}) =>
  ({ name, displayName, baseType: "integer", kind: "aggregation", additive: true, ...more }) as const;

/** Two counts of teams: before and after. */
const teams = (rows: readonly (readonly [string | null, number | null, number | null])[]) =>
  fixtures.makeResult(
    [TEAM, number("before", "Before"), number("after", "After")],
    rows.map((row) => [...row]),
  );

describeVisualization(change, {
  fits: revenueByYear,
  misfits: {
    result: () => fixtures.makeResult([TEAM, number("count", "Count")], [["A", 3]]),
    reason: /two numbers/,
  },
  stored: { name: "category", from: "this_year", to: "last_year", sort: "ascending" },
  resolvesTo: { name: "category", from: "this_year", to: "last_year", sort: "ascending" },
  gone: { to: GONE },
});

interface Seen {
  drawing: ChartDrawing;
  svg: string;
  notices: string[];
  /** The names written down the side, from the top. */
  names: string[];
  /** How each name's number changed, as its tooltip writes it. */
  changes: Map<string, string>;
}

/** The arrows drawn at a context's size and read back. */
async function seen(
  result: ResultSet,
  settings: StoredSettings = {},
  context: Partial<VizContext> = {},
): Promise<Seen> {
  const own = { ...staticContext(), ...context };
  const drawn = await draw("change", result, settings, own);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  const svg = chartToSVG(drawn.drawing, { width: own.width, height: own.height });
  const read = readDrawing(svg);
  const plot = read.plots[0];
  const names = read.labels
    .filter((label) => plot !== undefined && label.x < plot.x0 && label.y < plot.y1)
    .sort((a, b) => a.y - b.y)
    .map((label) => label.text);
  const changes = new Map(
    [...svg.matchAll(/<title>([^<]*?), [^<]*Change: ([^<]*)<\/title>/g)].map((match) => [
      match[1] ?? "",
      match[2] ?? "",
    ]),
  );
  return { drawing: drawn.drawing, svg, notices: noticeTexts(drawn.notices), names, changes };
}

describe("whether before and after fits", () => {
  const fit = (result: ResultSet) => change.suitability(result.columns, resultStats(result));
  const of = (...numbers: fixtures.ColumnSpec[]) =>
    fixtures.makeResult([TEAM, ...numbers], [["A", ...numbers.map(() => 1)]]);

  it("is offered first where its numbers are named so, then of one kind, then for any two", () => {
    expect(fit(revenueByYear())).toMatchObject({ fits: true, score: 0.55 });
    expect(fit(of(number("east", "East"), number("west", "West")))).toMatchObject({ score: 0.3 });
    const average = number("average", "Average", { baseType: "float", additive: false });
    expect(fit(of(number("count", "Count"), average))).toMatchObject({ score: 0.1 });
  });

  it("says what it needs", () => {
    const [before, after] = [number("before", "Before"), number("after", "After")];
    const reason = (result: ResultSet) => {
      const fits = fit(result);
      return fits.fits ? undefined : fits.reason;
    };
    expect(reason(fixtures.makeResult([before, after], [[1, 2]]))).toBe(
      "Needs a grouping: an arrow for each of its values.",
    );
    const region = { name: "region", displayName: "Region", baseType: "string" } as const;
    expect(reason(fixtures.makeResult([TEAM, region, before, after], [["A", "X", 1, 2]]))).toBe(
      "Needs one grouping: an arrow for each of its values.",
    );
    expect(
      reason(
        teams([
          ["A", 1, 2],
          ["A", 3, 4],
        ]),
      ),
    ).toBe("Needs one row for each name: an arrow goes from one number to one other.");
  });

  it("is never chosen of itself", () => {
    const result = revenueByYear();
    expect(registry.automatic(result.columns, resultStats(result))).not.toBe("change");
  });
});

describe("the numbers the arrows go between", () => {
  const picked = async (...numbers: fixtures.ColumnSpec[]) => {
    const result = fixtures.makeResult([TEAM, ...numbers], [["A", ...numbers.map(() => 1)]]);
    return (await change.load()).resolve(result.columns, resultStats(result), {}).settings;
  };

  it("are the ones named for a before and an after, whichever comes first", async () => {
    const settings = await picked(
      number("orders", "Orders"),
      number("sales_now", "Sales now"),
      number("sales_before", "Sales before"),
    );
    expect(settings).toMatchObject({
      from: "sales_before",
      to: "sales_now",
      xTitle: "Sales before → Sales now",
    });
  });

  it("are else the first two of one kind", async () => {
    const money = { semanticType: "currency" } as const;
    const settings = await picked(
      number("orders", "Orders"),
      number("east", "East", money),
      number("west", "West", money),
    );
    expect(settings).toMatchObject({ from: "east", to: "west" });
  });
});

describe("the arrows", () => {
  const result = () =>
    teams([
      ["Up", 10, 25],
      ["Same", 12, 12],
      ["Down", 30, 8],
      ["Up a little", 1200, 1201],
    ]);

  it("say how far each number went, a rise with a plus sign", async () => {
    const { changes } = await seen(result());
    expect(Object.fromEntries(changes)).toEqual({
      Up: "+15",
      Same: "0",
      Down: "-22",
      "Up a little": "+1",
    });
  });

  it("run in the results' order, or the largest rise or fall first", async () => {
    expect((await seen(result())).names).toEqual(["Up", "Same", "Down", "Up a little"]);
    expect((await seen(result(), { sort: "descending" })).names).toEqual([
      "Up",
      "Up a little",
      "Same",
      "Down",
    ]);
    expect((await seen(result(), { sort: "ascending" })).names).toEqual([
      "Down",
      "Same",
      "Up a little",
      "Up",
    ]);
  });

  it("are drawn in the colors of a waterfall's rises and falls, or a person's", async () => {
    const { svg } = await seen(result());
    // As Herceg draws a waterfall's steps, which Novi gives no colors of its own.
    const steps = await draw(
      "waterfall",
      fixtures.makeResult(
        [TEAM, number("amount", "Amount")],
        [
          ["A", 5],
          ["B", -3],
        ],
      ),
      { closing: "none" },
    );
    if (steps.drawing.kind !== "chart") throw new Error("not a chart");
    const waterfall = chartToSVG(steps.drawing, { width: 640, height: 360 });
    for (const slot of [2, 4]) {
      const color = paletteColor(slot, "light");
      expect(svg).toContain(`fill="${color}"`);
      expect(waterfall).toContain(`fill="${color}"`);
    }
    const chosen = await seen(result(), { increase: "#123456", decrease: "#654321" });
    expect(chosen.svg).toContain('fill="#123456"');
    expect(chosen.svg).toContain('fill="#654321"');
  });

  it("tell two numbers apart that no double does", async () => {
    const digits = { baseType: "decimal", encoding: "string" } as const;
    const large = fixtures.makeResult(
      [TEAM, number("before", "Before", digits), number("after", "After", digits)],
      [
        ["Up", "9007199254740992", "9007199254740993"],
        ["Same", "9007199254740993", "9007199254740993"],
      ],
    );
    const { changes, drawing } = await seen(large);
    expect(changes.get("Up")).toMatch(/^\+1(\.0+)?$/);
    expect(changes.get("Same")).toMatch(/^0(\.0+)?$/);
    expect(drawing.issues).toEqual([]);
  });

  it("are named with what the axis goes from and to, but on a small card", async () => {
    expect((await seen(result())).svg).toContain("Before → After");
    expect((await seen(result(), { xTitle: "Orders a day" })).svg).toContain("Orders a day");
    const { svg } = await seen(result(), {}, { width: 240, height: 160 });
    expect(svg).not.toContain("Before → After");
  });
});

describe("what before and after says", () => {
  it("counts the rows with no number before or after, or an infinite one", async () => {
    const { notices, names } = await seen(
      teams([
        ["Whole", 1, 2],
        ["New", null, 5],
        ["Gone", 4, null],
        ["Endless", 4, Number.POSITIVE_INFINITY],
      ]),
    );
    expect(names).toEqual(["Whole"]);
    expect([...notices].sort()).toEqual([
      "1 row has an infinite After and is not shown.",
      "1 row has no After and is not shown.",
      "1 row has no Before and is not shown.",
    ]);
  });

  it("draws the rows with no name on a line of their own, the last", async () => {
    const { names, notices } = await seen(
      teams([
        [null, 1, 2],
        ["A", 3, 4],
      ]),
    );
    expect(names).toEqual(["A", "(empty)"]);
    expect(notices).toEqual([]);
  });

  it("draws names that read alike each on its own line", async () => {
    const result = teams([
      [null, 1, 2],
      ["(empty)", 3, 4],
      ["null", 5, 6],
    ]);
    const { names, drawing } = await seen(result);
    expect(names).toEqual(["(empty)", "null", "(empty)"]);
    const info = drawing.marks.arrows;
    if (info === undefined) throw new Error("no arrows");
    const clicked = [0, 1, 2].map((row) => {
      const click = itemClick(info.table, { markId: "arrows", row, groups: [] });
      return clickedValues(click, { result, drawing })[0];
    });
    expect(clicked).toEqual([
      { column: "team", value: "(empty)" },
      { column: "team", value: "null" },
      { column: "team", value: null },
    ]);
  });

  it("names every arrow it draws, and counts the rows there is no line for", async () => {
    const result = teams(
      Array.from({ length: 30 }, (_, index) => [`Team ${index + 1}`, 100, 100 + index]),
    );
    const small = await seen(result, { sort: "descending" }, { width: 240, height: 160 });
    const table = small.drawing.marks.arrows?.table;
    expect(small.names).toHaveLength(table?.length ?? 0);
    expect(small.names.length).toBeGreaterThan(6);
    expect(small.names[0]).toBe("Team 30");
    expect(small.notices).toEqual([
      `${30 - small.names.length} rows are not shown, for want of room.`,
    ]);
    const large = await seen(result, { sort: "descending" }, { width: 960, height: 540 });
    expect(large.notices).toEqual([]);
    expect(large.names).toHaveLength(30);
  });
});

describe("a click on an arrow", () => {
  it("stands for its name, and the number it points at", async () => {
    const result = teams([
      ["A", 1, 5],
      ["B", 3, 2],
    ]);
    const { drawing } = await seen(result, { sort: "ascending" });
    const info = drawing.marks.arrows;
    if (info === undefined) throw new Error("no arrows");
    // The largest fall is first: the first arrow is the second row's.
    const click = itemClick(info.table, { markId: "arrows", row: 0, groups: [] });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "team", value: "B" },
      { column: "after", value: 2 },
    ]);
  });
});
