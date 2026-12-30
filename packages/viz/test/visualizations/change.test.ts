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
import { change, inOrder } from "../../src/visualizations/change/definition.ts";
import { revenueByYear } from "../../src/visualizations/change/example.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, itemClick, registry, staticContext } from "../helpers.ts";

const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
const number = (name: string, displayName: string, more: Partial<fixtures.ColumnSpec> = {}) =>
  ({
    name,
    displayName,
    baseType: "integer",
    kind: "aggregation",
    additive: true,
    ...more,
  }) as const;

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
  /** The pixels from each name's dot to its arrow's tip, less than 0 to the left; 0 for a dot alone. */
  ways: Map<string, number>;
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
  // On a name's line, its dot, and the tip of its head: the corner that stands alone.
  const ways = new Map(
    read.labels.flatMap(({ text, y }): [string, number][] => {
      const dot = read.glyphs.find((one) => one.symbol === "circle" && Math.abs(one.y - y) < 1);
      if (dot === undefined) return [];
      const head = read.polygons.find(({ points }) =>
        points.some(([, at]) => Math.abs(at - y) < 1),
      );
      const tip = head?.points.find(([, at]) => Math.abs(at - y) < 1);
      return [[text, tip === undefined ? 0 : tip[0] - dot.x]];
    }),
  );
  return { drawing: drawn.drawing, svg, notices: noticeTexts(drawn.notices), names, changes, ways };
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
    const blank = fixtures.makeResult([TEAM, before, after], [["A", 1, null]]);
    expect(reason(blank)).toBe("Needs two numbers to compare: one of the two holds none.");
    const region = { name: "region", displayName: "Region", baseType: "string" } as const;
    expect(reason(fixtures.makeResult([TEAM, region, before, after], [["A", "X", 1, 2]]))).toBe(
      "Needs a second grouping of just two values to compare, such as two years: filter the results to the two.",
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

  it("asks for a row that holds both numbers, and compares two that some row does", async () => {
    const [before, after] = [number("before", "Before"), number("after", "After")];
    const apart = teams([
      ["Tea", 20, null],
      ["Jam", null, 60],
    ]);
    expect(fit(apart)).toEqual({
      fits: false,
      reason: "Needs a row that holds both numbers compared; none here has both.",
    });
    // Neither does an infinite number, or the row of no month, have a place on the axis.
    const endless = teams([
      ["Tea", 20, Number.POSITIVE_INFINITY],
      ["Jam", null, 60],
    ]);
    expect(fit(endless)).toMatchObject({ fits: false });
    const month = { name: "month", baseType: "date", unit: "month" } as const;
    const nowhere = fixtures.makeResult(
      [month, before, after],
      [
        [null, 1, 2],
        [Date.UTC(2026, 0, 1), 3, null],
      ],
    );
    expect(fit(nowhere)).toMatchObject({ fits: false });
    expect(
      fit(
        teams([
          ["Tea", 20, null],
          [null, 1, 2],
        ]),
      ),
    ).toMatchObject({ fits: true });
    // A third number that shares a row with one of them is compared in place of the other.
    const three = fixtures.makeResult(
      [TEAM, before, after, number("stock", "Stock")],
      [
        ["Tea", 20, null, 7],
        ["Jam", null, 60, null],
      ],
    );
    expect(fit(three)).toMatchObject({ fits: true });
    const { settings, drawing } = await draw("change", three);
    expect(settings).toMatchObject({ from: "before", to: "stock" });
    if (drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawing.marks.arrows?.table.length).toBe(1);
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
    expect(settings).toMatchObject({ from: "sales_before", to: "sales_now" });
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

  it("say no change where only rounding tells two averages apart, and a small one where one is", async () => {
    const average = (name: string, displayName: string) =>
      number(name, displayName, { baseType: "float", additive: false });
    const result = fixtures.makeResult(
      [TEAM, average("before", "Before"), average("after", "After")],
      [
        ["Tea", 99.9, 99.90000000000002],
        ["Jam", 99.9, 99.900001],
      ],
    );
    const { changes, ways } = await seen(result);
    expect(changes).toEqual(
      new Map([
        ["Tea", "0"],
        ["Jam", "+0.000001"],
      ]),
    );
    expect(ways.get("Tea")).toBe(0);
    expect(ways.get("Jam")).toBeGreaterThan(0);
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

  it("show those colors as the automatic ones in the panel, as a waterfall does", async () => {
    for (const type of ["change", "waterfall"]) {
      const { panel } = await registry.load(type);
      const automatic = panel.sections
        .flatMap((section) => section.controls)
        .flatMap((control) => (control.kind === "color" ? [control.automatic] : []));
      expect(automatic.slice(0, 2)).toEqual([paletteColor(2, "auto"), paletteColor(4, "auto")]);
    }
  });

  describe("between numbers no double tells apart", () => {
    const digits = { baseType: "decimal", encoding: "string" } as const;
    const large = (rows: readonly (readonly [string, string | null, string])[]) =>
      fixtures.makeResult(
        [TEAM, number("before", "Before", digits), number("after", "After", digits)],
        rows.map((row) => [...row]),
      );
    const [P, Q, R, S] = [
      "9007199254740992",
      "9007199254740993",
      "9007199254740994",
      "9007199254740995",
    ] as const;

    it("point as their digits say, and not as doubles do", async () => {
      // Every pair of the four numbers: each column holds all four, or only some of them.
      const pairs = [P, Q, R, S].flatMap((before) => [P, Q, R, S].map((after) => [before, after]));
      const cases = [
        pairs,
        [[P, Q]],
        [
          [P, Q],
          [Q, Q],
        ],
        [
          [Q, R],
          [Q, S],
        ],
        [
          [S, Q],
          [P, S],
          [R, R],
        ],
      ];
      for (const rows of cases) {
        const names = rows.map((_, index) => String.fromCharCode(65 + index));
        const result = large(
          rows.map(([before = "", after = ""], index) => [names[index] ?? "", before, after]),
        );
        const { ways, changes } = await seen(result, {}, { width: 640, height: 480 });
        const expected = rows.map(([before = "", after = ""]) => BigInt(after) - BigInt(before));
        expect([...ways].map(([name, way]) => [name, Math.sign(way)])).toEqual(
          names.map((name, index) => [name, Math.sign(Number(expected[index]))]),
        );
        expect(names.map((name) => changes.get(name)?.replace(/\.0+$/, ""))).toEqual(
          expected.map((change) => `${change > 0n ? "+" : ""}${change}`),
        );
      }
    });

    it("say and give the numbers of their row, wherever they stand", async () => {
      const result = large([
        ["Up", P, Q],
        ["Same", Q, Q],
        ["Down", S, R],
      ]);
      const { drawing, svg } = await seen(result);
      expect(svg).toContain(
        "Up, Before: 9,007,199,254,740,992, After: 9,007,199,254,740,993, Change: +1<",
      );
      expect(svg).toContain(
        "Same, Before: 9,007,199,254,740,993, After: 9,007,199,254,740,993, Change: 0<",
      );
      expect(drawing.issues).toEqual([]);
      const info = drawing.marks.arrows;
      if (info === undefined) throw new Error("no arrows");
      for (const [row, after] of [Q, Q, R].entries()) {
        const click = itemClick(info.table, { markId: "arrows", row, groups: [] });
        expect(clickedValues(click, { result, drawing }).at(-1)).toEqual({
          column: "after",
          value: after,
        });
      }
    });

    it("keep a number's own mapping", async () => {
      const result = large([
        ["Up", "5", Q],
        ["Down", Q, P],
      ]);
      const { svg } = await seen(result, {
        columns: { before: { display: { mappings: [{ value: 5, text: "Five" }] } } },
      });
      expect(svg).toContain("Up, Before: Five, After: 9,007,199,254,740,993");
      expect(svg).toContain(
        "Down, Before: 9,007,199,254,740,993, After: 9,007,199,254,740,992, Change: -1<",
      );
    });

    // Beside a long arrow, a change of one in nine thousand million million takes no pixel.
    const mixed = [
      ["Up", P, Q],
      ["Same", Q, Q],
      ["Down", Q, P],
      ["Cross", "-50", "30"],
      ["Blank", null, "7"],
    ] as const;
    for (const width of [320, 640, 1280]) {
      it(`point their way however small beside another, ${width} pixels wide`, async () => {
        const { ways, notices } = await seen(large(mixed), {}, { width, height: 360 });
        const least = (name: string) => Math.abs(ways.get(name) ?? 0);
        expect([...ways].map(([name, way]) => [name, Math.sign(way)])).toEqual([
          ["Up", 1],
          ["Same", 0],
          ["Down", -1],
          ["Cross", 1],
        ]);
        // Past its dot, the head of an arrow is seen.
        for (const name of ["Up", "Down", "Cross"]) expect(least(name)).toBeGreaterThan(8);
        expect(notices).toEqual(["1 row has no Before and is not shown."]);
      });

      it(`read every end by its digits, ${width} pixels wide`, async () => {
        const { svg } = await seen(large(mixed), {}, { width, height: 360 });
        const described = /<desc[^>]*>([^<]*)<\/desc>/.exec(svg)?.[1] ?? "";
        // What Herceg reads off the axis is near; the ends themselves stand beside it.
        const sentence = "From the original values: ";
        expect(described).toContain(sentence);
        for (const [name, before, after] of mixed.slice(0, 4)) {
          const digits = [before, after].map((end) => BigInt(end ?? 0).toLocaleString("en-US"));
          expect(described).toContain(`${name} ${digits.join(" to ")}`);
          expect(svg).toContain(`${name}, Before: ${digits[0]}, After: ${digits[1]}`);
        }
        const herceg = described.slice(described.indexOf("Segment chart"));
        expect(herceg.match(/(?<!≈)-?9,007[\d,]+/g)).toBeNull();
        expect(herceg.match(/≈9,007[\d,]+/g)).not.toBeNull();
      });
    }

    it("write how far they go, between two doubles too", async () => {
      const { changes } = await seen(teams([["Up", -2, Number.MAX_SAFE_INTEGER]]));
      expect(changes.get("Up")).toBe("+9,007,199,254,740,993");
    });
  });

  for (const width of [320, 640, 1280]) {
    it(`show a small change beside large numbers, ${width} pixels wide`, async () => {
      const rows = [
        ["Risen", 4000, 4001],
        ["Fallen", 4001, 4000],
        ["First", 0, 1],
        ["Last", 9000, 9001],
        ["Whole", 0, 9000],
        ["Still", 4000, 4000],
      ] as const;
      const { ways, changes, svg } = await seen(teams(rows), {}, { width, height: 360 });
      expect([...ways].map(([name, way]) => [name, Math.sign(way)])).toEqual(
        rows.map(([name, before, after]) => [name, Math.sign(after - before)]),
      );
      for (const [name] of rows.slice(0, 5)) {
        expect(Math.abs(ways.get(name) ?? 0)).toBeGreaterThan(8);
      }
      expect(changes.get("Last")).toBe("+1");
      // An arrow drawn past the number it ends at is not read as ending there.
      const described = /<desc[^>]*>([^<]*)<\/desc>/.exec(svg)?.[1] ?? "";
      const herceg = described.slice(described.indexOf("Segment chart"));
      const read = [...herceg.matchAll(/(≈?)([\d,.]+) to (≈?)([\d,.]*\d)/g)];
      expect(read.length).toBeGreaterThan(0);
      for (const [, near, from, , to] of read) {
        if (near === "")
          expect(["0", "1", "4,000", "4,001", "9,000", "9,001"]).toEqual(
            expect.arrayContaining([from, to]),
          );
        else expect(described).toContain("Last 9,000 to 9,001");
      }
    });
  }

  it("says no end is near where each is read as it is", async () => {
    const { svg } = await seen(
      teams([
        ["Up", 10, 25],
        ["Same", 12, 12],
        ["A little", 20, 21],
      ]),
    );
    expect(svg).not.toContain("≈");
    expect(svg).not.toContain("From the original values");
  });

  it("are named with what the axis goes from and to, but on a small card", async () => {
    expect((await seen(result())).svg).toContain("Before to After");
    expect((await seen(result(), { xTitle: "Orders a day" })).svg).toContain("Orders a day");
    const { svg } = await seen(result(), {}, { width: 240, height: 160 });
    expect(svg).not.toContain("Before to After");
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

  it("names every arrow it draws at any height", async () => {
    const result = teams(Array.from({ length: 30 }, (_, index) => [`Team ${index + 1}`, 1, 4]));
    const unnamed: string[] = [];
    // A line more or less, by a pixel.
    for (let height = 80; height < 200; height++) {
      const { drawing, names } = await seen(result, {}, { width: 343, height });
      const drawn = drawing.marks.arrows?.table.length ?? 0;
      if (names.length !== drawn) unnamed.push(`${height}: ${names.length} of ${drawn}`);
    }
    expect(unnamed).toEqual([]);
  });
});

/** Revenue by category and a second grouping, each value of it a row of each category. */
const YEAR = { name: "year", displayName: "Year", baseType: "date", unit: "year" } as const;
const REVENUE = number("revenue", "Revenue");
const newYear = (year: number) => Date.UTC(year, 0, 1);
const byYear = (rows: readonly (readonly [string | null, number | null, number | null])[]) =>
  fixtures.makeResult(
    [TEAM, YEAR, REVENUE],
    rows.map(([team, year, value]) => [team, year === null ? null : newYear(year), value]),
  );
const twoYears = () =>
  byYear([
    ["A", 2026, 25],
    ["B", 2025, 30],
    ["A", 2025, 10],
    ["B", 2026, 8],
  ]);

describe("one number split by two values", () => {
  const fit = (result: ResultSet) => change.suitability(result.columns, resultStats(result));
  const titled = async (result: ResultSet, settings: StoredSettings = {}) =>
    (await seen(result, settings)).drawing.options.x;

  it("fits best between two periods, less between two other values, and is never automatic", () => {
    const years = twoYears();
    expect(fit(years)).toMatchObject({ fits: true, score: 0.55 });
    expect(registry.automatic(years.columns, resultStats(years))).not.toBe("change");
    const region = { name: "region", displayName: "Region", baseType: "string" } as const;
    const regions = fixtures.makeResult(
      [TEAM, region, REVENUE],
      [
        ["A", "East", 1],
        ["A", "West", 2],
        ["B", "East", 3],
      ],
    );
    expect(fit(regions)).toMatchObject({ fits: true, score: 0.3 });
    expect(registry.automatic(regions.columns, resultStats(regions))).not.toBe("change");
  });

  it("says what it needs of three years, of one, and of three groupings", () => {
    const three = byYear([
      ["A", 2024, 1],
      ["A", 2025, 2],
      ["A", 2026, 3],
      ["B", 2026, 3],
      ["C", 2026, 3],
    ]);
    const needs =
      "Needs a second grouping of just two values to compare, such as two years: filter the results to the two.";
    expect(fit(three)).toEqual({ fits: false, reason: needs });
    const one = byYear([
      ["A", 2026, 1],
      ["B", 2026, 2],
      ["C", 2026, 2],
    ]);
    expect(fit(one)).toEqual({ fits: false, reason: needs });
    const region = { name: "region", displayName: "Region", baseType: "string" } as const;
    expect(
      fit(fixtures.makeResult([TEAM, region, YEAR, REVENUE], [["A", "X", newYear(2026), 1]])),
    ).toEqual({
      fits: false,
      reason: "Needs two groupings at most: one to name the arrows, and one of two values.",
    });
  });

  it("asks for a name with a number at both values, and compares the number that has one", async () => {
    const none =
      "Needs a name with a number at both of the two values compared; none here has both.";
    const apart = byYear([
      ["A", 2025, 1],
      ["B", 2026, 2],
      ["C", 2026, 3],
      ["C", null, 4],
    ]);
    expect(fit(apart)).toEqual({ fits: false, reason: none });
    // Both of A's rows, with a number in one alone.
    const blank = byYear([
      ["A", 2025, null],
      ["A", 2026, 2],
    ]);
    expect(fit(blank)).toEqual({ fits: false, reason: none });
    const cost = number("cost", "Cost");
    const other = fixtures.makeResult(
      [TEAM, YEAR, REVENUE, cost],
      [
        ["A", newYear(2025), null, 3],
        ["A", newYear(2026), 2, 5],
        ["B", newYear(2026), 2, null],
      ],
    );
    expect(fit(other)).toMatchObject({ fits: true });
    const { changes } = await seen(other);
    expect(Object.fromEntries(changes)).toEqual({ A: "+2" });
  });

  it("says so in place of a saved chart whose results came to hold a third year", async () => {
    const three = byYear([
      ["A", 2024, 1],
      ["A", 2025, 2],
      ["A", 2026, 3],
    ]);
    await expect(draw("change", three, { name: "team", split: "year" })).rejects.toThrow(
      /just two values/,
    );
  });

  it("draws no arrow, and refuses nothing, where a saved chart's results hold no rows", async () => {
    const { names, notices } = await seen(byYear([]), { name: "team", split: "year" });
    expect(names).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("goes from the earlier year to the later, whatever order the rows are in", async () => {
    const { changes, svg } = await seen(twoYears());
    expect(Object.fromEntries(changes)).toEqual({ A: "+15", B: "-22" });
    expect(svg).toContain("A, 2025: 10, 2026: 25, Change: +15");
    expect(await titled(twoYears())).toMatchObject({ title: "Revenue: 2025 to 2026" });
  });

  it("goes the other way where a person swaps them", async () => {
    const { changes } = await seen(twoYears(), { swap: true });
    expect(Object.fromEntries(changes)).toEqual({ A: "-15", B: "+22" });
    expect(await titled(twoYears(), { swap: true })).toMatchObject({
      title: "Revenue: 2026 to 2025",
    });
  });

  it("names both ends on a phone, and as a person writes them", async () => {
    const phone = await seen(twoYears(), {}, { width: 358, height: 300 });
    expect(phone.svg).toContain("Revenue: 2025 to 2026");
    expect(await titled(twoYears(), { xTitle: "In a year" })).toMatchObject({ title: "In a year" });
    expect(await titled(twoYears(), { xTitle: "" })).not.toHaveProperty("title");
  });

  it("goes from the value that names a before, and from neither by its text", () => {
    const text = (value: string) => value;
    expect(inOrder(["Actual", "Plan"], text)).toEqual(["Plan", "Actual"]);
    expect(inOrder(["Last year", "This year"], text)).toEqual(["Last year", "This year"]);
    expect(inOrder(["Current", "Restated"], text)).toEqual(["Restated", "Current"]);
    expect(inOrder(["East", "West"], text)).toEqual(["East", "West"]);
  });

  it("counts the rows of a name with one of the two, of no year, and of no number", async () => {
    const { names, notices } = await seen(
      byYear([
        ["A", 2025, 10],
        ["A", 2026, 25],
        ["New", 2026, 5],
        ["Unknown", null, 7],
        ["Empty", 2025, null],
        ["Empty", 2026, 9],
      ]),
    );
    expect(names).toEqual(["A"]);
    expect([...notices].sort()).toEqual([
      "1 row has no Revenue and is not shown.",
      "1 row has no Year and is not shown.",
      "2 rows have no other Year to compare with and are not shown.",
    ]);
  });

  it("counts both rows of each arrow there is no line for", async () => {
    const result = byYear(
      Array.from({ length: 60 }, (_, index) => [
        `Team ${Math.floor(index / 2) + 1}`,
        2025 + (index % 2),
        index,
      ]),
    );
    const { names, notices } = await seen(result, {}, { width: 240, height: 160 });
    expect(notices).toEqual([`${60 - 2 * names.length} rows are not shown, for want of room.`]);
  });

  it("tells two numbers apart that no double does", async () => {
    const digits = { baseType: "decimal", encoding: "string" } as const;
    const result = fixtures.makeResult(
      [TEAM, YEAR, number("revenue", "Revenue", digits)],
      [
        ["A", newYear(2025), "9007199254740992"],
        ["A", newYear(2026), "9007199254740993"],
      ],
    );
    expect((await seen(result)).changes.get("A")).toMatch(/^\+1(\.0+)?$/);
  });

  it("stands for both rows of its name when clicked", async () => {
    const result = twoYears();
    const { drawing } = await seen(result);
    const info = drawing.marks.arrows;
    if (info === undefined) throw new Error("no arrows");
    const click = itemClick(info.table, { markId: "arrows", row: 0, groups: [] });
    const year = (value: number) => ({
      column: "year",
      from: newYear(value),
      to: newYear(value + 1),
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "team", value: "A" },
      {
        column: "revenue",
        of: [2025, 2026].map((value) => [{ column: "team", value: "A" }, year(value)]),
        whole: true,
      },
    ]);
    // The row before first, wherever the result holds it.
    expect(info.members).toEqual([
      [2, 0],
      [1, 3],
    ]);
  });

  it("says of a chart saved of two numbers that they can no longer be used", async () => {
    const result = fixtures.makeResult(
      [TEAM, YEAR, number("before", "Before"), number("after", "After")],
      [
        ["A", newYear(2025), 1, 2],
        ["A", newYear(2026), 3, 5],
      ],
    );
    const resolved = (await change.load()).resolve(result.columns, resultStats(result), {
      from: "before",
      to: "after",
    });
    expect(resolved.issues.map(({ key, reason }) => [key, reason])).toEqual([
      ["from", "unfit"],
      ["to", "unfit"],
    ]);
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
