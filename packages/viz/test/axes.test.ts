import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type ChartDrawing,
  chartToSVG,
  drawPicture,
  english,
  membersOf,
  noticeTexts,
  omissionNotices,
  resultStats,
  type StoredSettings,
  shownWhen,
} from "../src/index.ts";
import { pictureColors } from "../src/theme.ts";
import { axisMap, readDrawing } from "./drawn.ts";
import { faultsOf } from "./every.ts";
import { draw, registry, render, staticContext } from "./helpers.ts";

/** Months with a measure for each of `peaks`, each rising to its peak. */
function measures(peaks: readonly (number | null)[], series = false) {
  const names = peaks.map((_, index) => `m${index + 1}`);
  const months = [0, 1, 2, 3].map((month) => Date.UTC(2025, month, 1));
  const rows = (series ? ["North", "South"] : [null]).flatMap((region) =>
    months.map((month, at) => [
      month,
      ...(region === null ? [] : [region]),
      ...peaks.map((peak) => (peak === null ? null : (peak * (at + 1)) / months.length)),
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

describe("value axes chosen for measures of sizes far apart", () => {
  for (const type of ["line", "combo"]) {
    it(`${type}: nine times apart share one axis; eleven times apart, the smaller goes right`, async () => {
      expect(await rightOf(type, [900, 100])).toEqual([]);
      expect(await rightOf(type, [1100, 100])).toEqual(["m2"]);
      expect(await rightOf(type, [100, 1100])).toEqual(["m1"]);
    });

    it(`${type}: three measures in two groups take two axes`, async () => {
      expect(await rightOf(type, [1000, 50, 900])).toEqual(["m2"]);
      expect(await rightOf(type, [40, 50, 900])).toEqual(["m1", "m2"]);
    });

    it(`${type}: the smallest group of one takes its own axis at two tenfold steps`, async () => {
      for (const [peaks, choices] of [
        [
          [100, -10, 1000],
          ["right", "own", "left"],
        ],
        [
          [1, 10, 12, 120, 121],
          ["own", "right", "right", "left", "left"],
        ],
        [
          [1, 2, -20, 200, 201],
          ["right", "right", "own", "left", "left"],
        ],
        [
          [1, 2, 20, 21, 210],
          ["right", "right", "left", "left", "own"],
        ],
        [[1, 2, 20, 21, 210, 220], Array(6).fill("left")],
        [[1, 10, 100, 1000], Array(4).fill("left")],
        [[0, 1, 10, 100], Array(4).fill("left")],
        [[null, 1, 10, 100], Array(4).fill("left")],
      ] as const) {
        const drawn = await draw(type, measures(peaks));
        expect(drawn.settings, String(peaks)).toMatchObject({
          seriesSettings: Object.fromEntries(choices.map((axis, i) => [`m${i + 1}`, { axis }])),
        });
      }
    });

    it(`${type}: a choice for one of three turns off both automatic splits`, async () => {
      for (const axis of ["left", "right", "own"]) {
        const drawn = await draw(type, measures([1, 10, 100]), {
          seriesSettings: { m3: { axis } },
        });
        expect(drawn.settings).toMatchObject({
          seriesSettings: { m1: { axis: "left" }, m2: { axis: "left" }, m3: { axis } },
        });
      }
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

/** The measures have different peaks and shapes, so a mark on the wrong scale moves. */
function sales(along: "names" | "months" | "instants" | "numbers", four = false) {
  const time = along === "months" || along === "instants";
  return fixtures.makeResult(
    [
      {
        name: "place",
        baseType: time ? "datetime" : along === "numbers" ? "integer" : "string",
        ...(along === "months" ? { unit: "month" as const } : {}),
      },
      { name: "revenue", baseType: "float", kind: "aggregation", additive: true },
      { name: "orders", baseType: "integer", kind: "aggregation", additive: true },
      {
        name: "rate",
        displayName: "Conversion",
        baseType: "float",
        kind: "aggregation",
        display: {
          format: { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 },
        },
      },
      ...(four
        ? [{ name: "items", baseType: "integer" as const, kind: "aggregation" as const }]
        : []),
    ],
    [
      [500000, 300, 0.25, 3],
      [800000, 400, 0.12, 5],
      [750000, 240, 0.3, 4],
    ].map((values, index) => [
      time
        ? Date.UTC(2025, index, 1)
        : along === "numbers"
          ? index + 1
          : (["A", "B", "C"][index] ?? ""),
      ...values,
    ]),
  );
}

describe("a measure on its own axis", () => {
  for (const along of ["names", "months", "instants", "numbers"] as const) {
    for (const type of ["combo", "line"]) {
      for (const four of [false, true]) {
        it(`${type}: draws ${four ? "four" : "three"} separate axes along ${along}`, async () => {
          const result = sales(along, four);
          const stored: StoredSettings = four
            ? {
                seriesSettings: {
                  orders: { axis: "right" },
                  rate: { axis: "own" },
                  items: { axis: "own", ...(type === "combo" ? { display: "area" } : {}) },
                },
              }
            : {};
          const drawing = (await draw(type, result, stored)).drawing as ChartDrawing;
          const read = readDrawing(render(drawing, result));
          const titles = read.writings
            .filter((word) => word.turned)
            .sort((a, b) => a.x - b.x)
            .map((word) => word.text);
          expect(titles).toEqual(["Revenue", "Orders", "Conversion", ...(four ? ["Items"] : [])]);
          const plot = read.plots[0];
          if (!plot) throw new Error("Missing plot");
          for (const side of ["left", "right", 1, ...(four ? [2] : [])] as const) {
            const map = axisMap(read, side);
            if (!map) throw new Error(`No ticks on ${side}`);
            expect(map(plot.y1)).toBeLessThanOrEqual(0.0001);
            expect(map(plot.y0)).toBeGreaterThan(0);
          }
          expect(faultsOf(await registry.load(type), type, result, stored)).toEqual([]);
        });
      }
    }

    if (along !== "instants") {
      it(`stands three bars side by side along ${along}, the last on its own axis`, async () => {
        const result = sales(along);
        const stored = {
          seriesSettings: { orders: { display: "bar" }, rate: { display: "bar" } },
          labels: true,
        };
        const drawing = (await draw("combo", result, stored)).drawing as ChartDrawing;
        const { items } = renderToSVG(
          { ...drawing.options, width: 640, height: 360 },
          { report: "items" },
        );
        for (let row = 0; row < result.rowCount; row++) {
          const bars = items.filter((item) => item.row === row).sort((a, b) => a.box.x - b.box.x);
          expect(bars.map((bar) => bar.markId)).toEqual([
            "bar-left",
            "bar-right",
            "bar-Conversion",
          ]);
          for (const [i, bar] of bars.entries()) {
            const next = bars[i + 1];
            if (next) expect(bar.box.x + bar.box.width).toBeLessThanOrEqual(next.box.x + 0.1);
          }
        }
        expect(faultsOf(await registry.load("combo"), "combo", result, stored)).toEqual([]);
      });
    }
  }

  for (const display of ["line", "area"]) {
    it(`places the ${display}'s dots and value labels against its percentage ticks`, async () => {
      const result = sales("names");
      const stored = { seriesSettings: { rate: { display } }, markers: true, labels: true };
      const drawing = (await draw("combo", result, stored)).drawing as ChartDrawing;
      const read = readDrawing(render(drawing, result));
      const map = axisMap(read, 1);
      if (!map) throw new Error("No percentage axis");
      const color = drawing.series.find(({ key }) => key === "rate")?.color.toLowerCase();
      const dots = read.glyphs.filter((dot) => dot.fill.toLowerCase() === color);
      expect(dots.map((dot) => Number(map(dot.y).toFixed(3)))).toEqual([0.25, 0.12, 0.3]);
      const label = read.writings.find((word) => word.text === "12.0%" && word.halo);
      expect(map((label?.y ?? 0) + 10)).toBeCloseTo(0.12, 2);
    });
  }

  // Revenue reads on the left, Orders on the right, Conversion on an axis of
  // its own: their sizes are each more than tenfold apart.
  const three = ["revenue", "orders", "rate"];
  /** Charts whose measures can read on axes apart, and those whose always share one. */
  const APART = ["line", "combo"];
  const SHARED = ["area", "bar", "row"];
  const goals: {
    name: string;
    types: string[];
    y: string[];
    goal: number;
    goalFor?: string;
    series?: Record<string, { axis: string }>;
    stack?: string;
    /** The measure the goal is drawn for (none where all share one axis), and the axis it reads on. */
    reads: [measure: string | null, axis: "left" | "right" | "Conversion"];
    /** What is written on its line. */
    label: string;
    /** Its value, in its measure's own format. */
    written: string;
    /** Whether the axis would write that value otherwise, so the line brings its own words. */
    otherwise?: boolean;
    /** Said where the goal was set for a measure the chart does not draw. */
    moved?: string;
  }[] = [
    {
      name: "one measure",
      types: ["line", ...SHARED, "scatter"],
      y: ["revenue"],
      goal: 600000,
      reads: ["revenue", "left"],
      label: "Target",
      written: "600,000",
    },
    {
      name: "one measure, another stored",
      types: ["line", ...SHARED, "scatter"],
      y: ["revenue"],
      goal: 600000,
      goalFor: "rate",
      reads: ["revenue", "left"],
      label: "Target",
      written: "600,000",
      moved: "The goal was set for Conversion; it is drawn for Revenue.",
    },
    {
      name: "two, unset",
      types: APART,
      y: ["revenue", "rate"],
      goal: 600000,
      reads: ["revenue", "left"],
      label: "Target for Revenue: 600,000",
      written: "600,000",
    },
    {
      name: "two, the second's",
      types: APART,
      y: ["revenue", "rate"],
      goal: 0.15,
      goalFor: "rate",
      reads: ["rate", "right"],
      label: "Target for Conversion: 15.0%",
      written: "15.0%",
    },
    {
      name: "two, unset, the first on the right",
      types: APART,
      y: ["rate", "revenue"],
      goal: 0.15,
      reads: ["rate", "right"],
      label: "Target for Conversion: 15.0%",
      written: "15.0%",
    },
    {
      name: "two on the shared axes by choice, the first on the right",
      types: APART,
      y: ["orders", "revenue"],
      goal: 350,
      series: { orders: { axis: "right" } },
      reads: ["orders", "right"],
      label: "Target for Orders: 350",
      written: "350",
    },
    {
      name: "three, unset",
      types: APART,
      y: three,
      goal: 600000,
      reads: ["revenue", "left"],
      label: "Target for Revenue: 600,000",
      written: "600,000",
    },
    {
      name: "three, the left's",
      types: APART,
      y: three,
      goal: 600000,
      goalFor: "revenue",
      reads: ["revenue", "left"],
      label: "Target for Revenue: 600,000",
      written: "600,000",
    },
    {
      name: "three, the right's",
      types: APART,
      y: three,
      goal: 350,
      goalFor: "orders",
      reads: ["orders", "right"],
      label: "Target for Orders: 350",
      written: "350",
    },
    {
      name: "three, the own axis'",
      types: APART,
      y: three,
      goal: 0.15,
      goalFor: "rate",
      reads: ["rate", "Conversion"],
      label: "Target for Conversion: 15.0%",
      written: "15.0%",
    },
    {
      name: "three, unset, the first on its own axis",
      types: APART,
      y: ["rate", "orders", "revenue"],
      goal: 0.15,
      reads: ["rate", "Conversion"],
      label: "Target for Conversion: 15.0%",
      written: "15.0%",
    },
    {
      name: "a share on one axis with an amount",
      types: APART,
      y: three,
      goal: 0.15,
      goalFor: "rate",
      series: { orders: { axis: "right" }, rate: { axis: "left" } },
      reads: ["rate", "left"],
      label: "Target for Conversion: 15.0%",
      written: "15.0%",
      otherwise: true,
    },
    {
      name: "a measure the chart no longer draws",
      types: APART,
      y: ["revenue", "rate"],
      goal: 350,
      goalFor: "orders",
      reads: ["revenue", "left"],
      label: "Target for Revenue: 350",
      written: "350",
      moved: "The goal was set for Orders; it is drawn for Revenue.",
    },
    {
      name: "a measure the results no longer have",
      types: APART,
      y: three,
      goal: 350,
      goalFor: "items",
      reads: ["revenue", "left"],
      label: "Target for Revenue: 350",
      written: "350",
      moved: "The goal was set for items; it is drawn for Revenue.",
    },
    {
      name: "measures that share one axis",
      types: SHARED,
      y: ["revenue", "orders"],
      goal: 350,
      goalFor: "orders",
      reads: [null, "left"],
      label: "Target",
      written: "350",
    },
    {
      name: "a stack to 100%",
      types: SHARED,
      y: ["revenue", "orders"],
      goal: 0.5,
      stack: "normalized",
      reads: [null, "left"],
      label: "Target",
      written: "50%",
      otherwise: true,
    },
  ];
  /** The sentences of a chart's description that say something of its goal, by its name. */
  const saidOf = (goal: string, description: string) =>
    description.split(/(?<=\.) /).filter((sentence) => sentence.includes(goal));
  /** What a chart of `type` stores to draw `y`. */
  const measured = (type: string, y: readonly string[]): StoredSettings =>
    type === "scatter" ? { x: "orders", y: y[0] ?? null } : { y: [...y] };
  const cases = goals.flatMap(({ types, ...one }) => types.map((type) => ({ type, ...one })));

  it.each(cases)(
    "draws a goal for its measure, on that measure's axis: $type, $name",
    async ({ type, y, goal, goalFor, series, stack, reads, label, written, otherwise, moved }) => {
      const result = sales("names");
      const stored = {
        ...measured(type, y),
        goal,
        goalLabel: "Target",
        ...(goalFor === undefined ? {} : { goalFor }),
        ...(series === undefined ? {} : { seriesSettings: series }),
        ...(stack === undefined ? {} : { stack }),
      };
      const drawn = await draw(type, result, stored);
      const drawing = drawn.drawing as ChartDrawing;
      const [measure, axis] = reads;
      expect((drawn.settings as { goalFor: string | null }).goalFor).toBe(
        APART.includes(type) ? measure : null,
      );
      const mark = drawing.options.marks.find((each) => each.spec?.id === "goal")?.spec;
      expect((mark as { axis?: string } | undefined)?.axis ?? "left").toBe(axis);
      // The line stands at the goal against the ticks of that axis, and no other.
      const svg = render(drawing, result);
      const read = readDrawing(svg);
      const along = type === "row" ? "x" : axis === "Conversion" ? 1 : axis;
      const map = axisMap(read, along);
      if (!map) throw new Error(`No ticks on ${axis}`);
      const name = read.writings.find((word) => word.text === label);
      if (name === undefined) throw new Error("The goal's name is not written");
      const pixel = (goal - map(0)) / (map(1) - map(0));
      expect(Math.abs((type === "row" ? name.x : name.y) - pixel)).toBeLessThan(20);
      // It is readable over a bar: in a halo, or on a stroke of the card's color.
      const card = pictureColors("light").card.toLowerCase();
      const onCard = read.runs.some(
        ({ stroke, points }) =>
          stroke.toLowerCase() === card &&
          points.every(([, y]) => Math.abs(y - name.y) < 6) &&
          Math.abs(Math.min(...points.map(([x]) => x)) - name.x) < 1,
      );
      const several = label.includes(":");
      const own = several || otherwise === true;
      expect({ halo: name.halo, onCard }).toEqual({ halo: !own, onCard: own });
      // Everything said of it says the measure, among several, and the value as that measure's.
      const whole = several ? label : `${label}: ${written}`;
      expect(drawing.lines).toEqual([{ id: "goal", label, words: whole }]);
      expect(saidOf("Target", read.description)).toEqual([
        own ? `${whole}.` : `Rule: ${label} (${type === "row" ? "x" : "y"} ${written}).`,
      ]);
      const picture = drawPicture(await registry.load(type), type, result, stored, {
        title: "Sales",
        theme: "light",
        locale: "en-US",
      });
      expect(picture.description).toContain(`${whole}.`);
      expect(drawn.changed.map((issue) => issue.message)).toEqual(moved ? [moved] : []);
      expect(noticeTexts(drawn.notices)).toEqual(moved ? [moved] : []);
    },
  );

  const outside: { name: string; type: string; stored: StoredSettings; said: RegExp }[] = [
    {
      name: "below zero, its measure not drawn",
      type: "line",
      stored: { y: ["revenue"], yScale: "log", goal: -15, goalFor: "rate" },
      said: /^Target \([-\u2212]15\) is outside what the chart shows\.$/,
    },
    {
      name: "past a set end, its measure not drawn",
      type: "line",
      stored: { y: ["revenue", "orders"], yMax: 900000, goal: 1500000, goalFor: "rate" },
      said: /^Target \(1,500,000\) is outside what the chart shows\.$/,
    },
    {
      name: "below zero on a logarithmic axis",
      type: "line",
      stored: { y: ["revenue"], yScale: "log", goal: -15 },
      said: /^Target \([-\u2212]15\) is outside what the chart shows\.$/,
    },
    {
      name: "below zero on a logarithmic axis of one of several measures",
      type: "combo",
      stored: {
        y: ["revenue", "orders"],
        seriesSettings: { revenue: { display: "line" } },
        yScale: "log",
        goal: -15,
      },
      said: /^Target for Revenue \([-\u2212]15\) is outside what the chart shows\.$/,
    },
    ...["line", "scatter", ...SHARED].map((type) => ({
      name: "past an end a person set",
      type,
      stored: { ...measured(type, ["revenue"]), yMax: 900000, goal: 1500000 },
      said: /^Target \(1,500,000\) is outside what the chart shows\.$/,
    })),
    {
      name: "past an end a person set, for one of several measures",
      type: "combo",
      stored: { y: ["revenue", "orders"], yMax: 900000, goal: 1500000 },
      said: /^Target for Revenue \(1,500,000\) is outside what the chart shows\.$/,
    },
    {
      name: "before an end a person set",
      type: "line",
      stored: { y: ["revenue"], yMin: 100000, goal: 50 },
      said: /^Target \(50\) is outside what the chart shows\.$/,
    },
    ...SHARED.map((type) => ({
      name: "more than the whole of a stack to 100%",
      type,
      stored: { y: ["revenue", "orders"], stack: "normalized", goal: 6 },
      said: /^Target \(600%\) is outside what the chart shows\.$/,
    })),
  ];
  it.each(outside)(
    "says of a goal its axis cannot show that it is outside, and nothing else: $type, $name",
    async ({ type, stored: own, said }) => {
      const result = sales("names");
      const stored = { ...own, goalLabel: "Target" };
      const drawn = await draw(type, result, stored);
      const drawing = drawn.drawing as ChartDrawing;
      expect(drawn.changed).toEqual([]);
      const texts = noticeTexts(drawn.notices);
      expect(texts).toEqual([expect.stringMatching(said)]);
      expect(drawing.lines).toBeUndefined();
      expect(drawing.annotations ?? []).not.toContain("goal");
      expect(drawing.options.marks.some((mark) => mark.spec?.id === "goal")).toBe(false);
      const read = readDrawing(render(drawing, result));
      expect(read.description).toContain(texts[0]);
      expect(read.description).not.toContain("Rule");
      const picture = drawPicture(await registry.load(type), type, result, stored, {
        title: "Sales",
        theme: "light",
        locale: "en-US",
      });
      expect(picture.description).toContain(texts[0]);
      expect(picture.description.split("Target")).toHaveLength(2);
      expect(picture.svg).not.toContain("Rule");
    },
  );

  it.each([
    [0.000001, "<0.001%", true],
    [0.0004, "0.04%", true],
    [0.99999999, ">99.999%", true],
    [1, "100%", true],
    [1.000001, ">100%", false],
    [1.2, "120%", false],
    [-0.000001, ">-0.001%", false],
  ] as const)(
    "says which side of none and of the whole a goal of %s of a stack is on: %s",
    async (goal, said, shown) => {
      const stored = { y: ["revenue", "orders"], stack: "normalized", goal };
      const { drawing, notices } = await draw("bar", sales("names"), stored);
      const { lines = [] } = drawing as ChartDrawing;
      expect(lines.map((line) => line.words)).toEqual(shown ? [`Goal: ${said}`] : []);
      expect(noticeTexts(notices)).toEqual(
        shown ? [] : [`Goal (${said}) is outside what the chart shows.`],
      );
    },
  );

  it.each(["line", "combo", "scatter", ...SHARED])(
    "%s: an axis with one end set grows at the other to hold the goal",
    async (type) => {
      const result = sales("names");
      const y = type === "combo" ? ["revenue", "orders"] : ["revenue"];
      const stored = { ...measured(type, y), yMin: 0, goal: 1500000, goalLabel: "Target" };
      const drawn = await draw(type, result, stored);
      expect(noticeTexts(drawn.notices)).toEqual([]);
      const drawing = drawn.drawing as ChartDrawing;
      const axis = type === "row" ? drawing.options.x : drawing.options.y;
      expect((axis as { domain?: unknown }).domain).toEqual([0, 1500000]);
      const { texts } = readDrawing(render(drawing, result));
      expect(texts.some((text) => text.startsWith("Target"))).toBe(true);
    },
  );

  // Too narrow for the words, and wide enough for them but small, where charts write no names.
  it.each([
    { width: 320, height: 200 },
    { width: 440, height: 175 },
    { width: 640, height: 200 },
  ])(
    "writes a goal's name alone on a chart with no room for its measure, and says the measure: $width by $height",
    async (size) => {
      const result = sales("names");
      const stored = { y: ["revenue", "rate"], goal: 0.15, goalFor: "rate", goalLabel: "Target" };
      const drawing = (await draw("line", result, stored, { ...staticContext(), ...size }))
        .drawing as ChartDrawing;
      expect(drawing.lines).toEqual([
        { id: "goal", label: "Target", words: "Target for Conversion: 15.0%" },
      ]);
      const read = readDrawing(chartToSVG(drawing, size));
      expect(read.texts).toContain("Target");
      expect(saidOf("Target", read.description)).toEqual(["Target for Conversion: 15.0%."]);
    },
  );

  it.each([
    { type: "line", labels: false, size: { width: 440, height: 175 } },
    { type: "line", labels: true, size: { width: 440, height: 175 } },
    { type: "line", labels: false, size: { width: 340, height: 238 } },
    { type: "line", labels: true, size: { width: 340, height: 238 } },
    { type: "combo", labels: true, size: { width: 440, height: 175 } },
  ])(
    "keeps a goal's name where a small chart writes no values: $type, values asked for $labels, $size.width by $size.height",
    async ({ type, labels, size }) => {
      const result = sales("names");
      const lines = Object.fromEntries(three.map((name) => [name, { display: "line" }]));
      const stored = {
        y: three,
        goal: 0.15,
        goalFor: "rate",
        goalLabel: "Target",
        labels,
        ...(type === "combo" ? { seriesSettings: lines } : {}),
      };
      const drawing = (await draw(type, result, stored, { ...staticContext(), ...size }))
        .drawing as ChartDrawing;
      const read = readDrawing(chartToSVG(drawing, size));
      expect(read.texts.filter((text) => text.includes("Target"))).toEqual(["Target"]);
      expect(saidOf("Target", read.description)).toEqual(["Target for Conversion: 15.0%."]);
    },
  );

  it("leaves the name off a goal's own line among values written on the marks, and says it", async () => {
    const result = sales("names");
    const stored = { y: ["revenue", "orders"], stack: "normalized", goal: 0.5, labels: true };
    const drawing = (await draw("bar", result, stored)).drawing as ChartDrawing;
    expect(drawing.lines).toEqual([{ id: "goal", label: "", words: "Goal: 50%" }]);
    const read = readDrawing(render(drawing, result));
    expect(read.texts).not.toContain("Goal");
    expect(saidOf("Goal", read.description)).toEqual(["Goal: 50%."]);
  });

  it("names a goal's measure among values written on the marks, and says its value once", async () => {
    const result = sales("names");
    const stored = { y: ["revenue", "rate"], goal: 0.15, goalFor: "rate", labels: true };
    const drawing = (await draw("line", result, stored)).drawing as ChartDrawing;
    expect(drawing.lines).toEqual([
      { id: "goal", label: "Goal for Conversion", words: "Goal for Conversion: 15.0%" },
    ]);
    const read = readDrawing(render(drawing, result));
    expect(read.texts).toContain("Goal for Conversion");
    expect(saidOf("Goal", read.description)).toEqual(["Rule: Goal for Conversion (y 15.0%)."]);
  });

  it("calls a goal whose label was emptied a goal, and writes nothing on its line", async () => {
    const result = sales("names");
    const stored = { y: ["revenue"], goal: 600000, goalLabel: "" };
    const drawing = (await draw("line", result, stored)).drawing as ChartDrawing;
    expect(drawing.lines).toEqual([{ id: "goal", label: "", words: "Goal: 600,000" }]);
    const read = readDrawing(render(drawing, result));
    expect(saidOf("Goal", read.description)).toEqual(["Goal: 600,000."]);
  });

  it("puts a goal back for its measure once the chart draws it again", async () => {
    const result = sales("names");
    const stored = { goal: 0.15, goalFor: "rate" };
    const without = await draw("line", result, { ...stored, y: ["revenue"] });
    expect(noticeTexts(without.notices)).toEqual([
      "The goal was set for Conversion; it is drawn for Revenue.",
    ]);
    const restored = await draw("line", result, { ...stored, y: ["revenue", "rate"] });
    expect(noticeTexts(restored.notices)).toEqual([]);
    expect((restored.drawing as ChartDrawing).lines?.[0]?.words).toBe("Goal for Conversion: 15.0%");
  });

  it("tells two measures of one name apart in a goal's words as their axes do", async () => {
    const result = sales("names");
    const stored = {
      y: three,
      goal: 0.15,
      goalFor: "rate",
      columns: { orders: { title: "Sales" }, rate: { title: "Sales" } },
    };
    const drawing = (await draw("line", result, stored)).drawing as ChartDrawing;
    expect(drawing.lines?.[0]?.words).toBe("Goal for Sales (2): 15.0%");
    expect(drawing.options.yAxes?.map((axis) => axis.name)).toEqual(["Sales (2)"]);
  });

  /** What a chart calls a measure it draws, by what it says of a goal for it. */
  const called = async (type: string, stored: StoredSettings, measure: string) => {
    const alone = { ...stored, goalFor: measure };
    const drawing = (await draw(type, sales("names"), alone)).drawing as ChartDrawing;
    return /^Goal for (.+): /.exec(drawing.lines?.[0]?.words ?? "")?.[1];
  };
  const Sales = { title: "Sales" };
  const moved: { name: string; stored: StoredSettings; set: string; drawn: string }[] = [
    {
      name: "the one not drawn has the name of one that is, and comes before it in the results",
      stored: {
        y: ["rate", "revenue"],
        goalFor: "orders",
        columns: { orders: Sales, rate: Sales },
      },
      set: "Sales (2)",
      drawn: "Sales",
    },
    {
      name: "the one not drawn has the name of the only one drawn",
      stored: { y: ["rate"], goalFor: "orders", columns: { orders: Sales, rate: Sales } },
      set: "Sales (2)",
      drawn: "Sales",
    },
    {
      name: "two of one name, drawn in another order than the results'",
      stored: {
        y: ["rate", "orders"],
        goalFor: "revenue",
        columns: { orders: Sales, rate: Sales },
      },
      set: "Revenue",
      drawn: "Sales",
    },
    {
      name: "three of one name, one not drawn",
      stored: {
        y: ["rate", "revenue"],
        goalFor: "orders",
        columns: { revenue: Sales, orders: Sales, rate: Sales },
      },
      set: "Sales (3)",
      drawn: "Sales",
    },
    {
      name: "a title as a series over its column's",
      stored: {
        y: ["rate", "revenue"],
        goalFor: "orders",
        columns: { rate: { title: "Rate" }, orders: { title: "Orders placed" } },
        seriesSettings: { rate: { title: "Win rate" }, orders: { title: "Baskets" } },
      },
      set: "Baskets",
      drawn: "Win rate",
    },
    {
      name: "one the results no longer have, by the name it was saved under",
      stored: { y: ["rate", "revenue"], goalFor: "items", columns: { items: Sales, rate: Sales } },
      set: "Sales (2)",
      drawn: "Sales",
    },
    {
      name: "a lost column of a SQL question, by its label",
      stored: { y: ["rate", "revenue"], goalFor: `__novi_${"a".repeat(32)}_${"b".repeat(32)}_fee` },
      set: "fee",
      drawn: "Conversion",
    },
    {
      name: "a lost column of a SQL question without a label",
      stored: { y: ["rate", "revenue"], goalFor: `__novi_${"a".repeat(64)}` },
      set: "Missing column",
      drawn: "Conversion",
    },
  ];
  it.each(moved)(
    "names measures in the notice of a goal drawn for another as the chart does: $name",
    async ({ stored, set, drawn }) => {
      const own = { ...stored, goal: 0.15 };
      const several = (stored.y as string[]).length > 1;
      // A combo of one stored measure chooses its measures itself.
      for (const type of several ? ["line", "combo"] : ["line"]) {
        const { notices } = await draw(type, sales("names"), own);
        expect(noticeTexts(notices)).toEqual([
          `The goal was set for ${set}; it is drawn for ${drawn}.`,
        ]);
        if (several) expect(await called(type, own, "rate")).toBe(drawn);
      }
    },
  );

  it("keeps a goal with its measure through a new name for it", async () => {
    const result = sales("names");
    const names: StoredSettings[] = [
      { columns: { rate: { title: "Win rate" } } },
      { seriesSettings: { rate: { title: "Win rate" } } },
    ];
    for (const named of names) {
      const drawn = await draw("line", result, {
        y: ["revenue", "rate"],
        goal: 0.15,
        goalFor: "rate",
        ...named,
      });
      expect(drawn.changed).toEqual([]);
      expect((drawn.drawing as ChartDrawing).lines?.[0]?.words).toBe("Goal for Win rate: 15.0%");
    }
  });

  it("says nothing of a stored measure while there is no goal, and keeps it stored", async () => {
    const result = sales("names");
    const stored = { y: ["revenue", "rate"], goalFor: "orders" };
    const drawn = await draw("line", result, stored);
    expect(drawn.changed).toEqual([]);
    expect((drawn.settings as { goalFor: string | null }).goalFor).toBe("revenue");
  });

  it("asks whose goal it is only with a goal and more than one measure", async () => {
    const result = sales("names");
    const implementation = await registry.load("line");
    const control = implementation.panel.sections
      .flatMap((section) => section.controls)
      .find((each) => each.key === "goalFor");
    if (control?.kind !== "member") throw new Error("No control for the goal's measure");
    const shown = (stored: StoredSettings) => {
      const { settings } = implementation.resolve(result.columns, resultStats(result), stored);
      const state = {
        panel: implementation.panel,
        columns: result.columns,
        stats: resultStats(result),
        stored,
        resolved: (key: string) => (settings as Record<string, unknown>)[key],
      };
      return shownWhen(control, state) ? membersOf(control, state) : null;
    };
    expect(shown({ y: three })).toBeNull();
    expect(shown({ y: ["revenue"], goal: 1 })).toBeNull();
    expect(shown({ y: ["rate", "revenue"], goal: 1 })).toEqual(["rate", "revenue"]);
    expect(shown({ y: three, goal: 1, goalFor: "items" })).toEqual(three);
    // Measures split by a grouping share one axis: the goal is that axis'.
    const split = measures([1100, 100], true);
    const stored = { series: "region", goal: 1, goalFor: "m2" };
    const resolved = implementation.resolve(split.columns, resultStats(split), stored);
    expect(resolved.issues).toEqual([]);
    expect((resolved.settings as { goalFor: string | null }).goalFor).toBeNull();
    expect(
      shownWhen(control, {
        panel: implementation.panel,
        columns: split.columns,
        stats: resultStats(split),
        stored,
        resolved: (key: string) => (resolved.settings as Record<string, unknown>)[key],
      }),
    ).toBe(false);
    // Charts whose measures always share one axis do not have the control.
    for (const type of ["bar", "row", "area", "scatter"]) {
      const { panel } = await registry.load(type);
      const keys = panel.sections.flatMap((section) => section.controls).map((each) => each.key);
      expect(keys, type).toContain("goal");
      expect(keys, type).not.toContain("goalFor");
    }
  });

  it("counts cut rows on the left alone and keeps an independent area linear beside a log axis", async () => {
    const result = sales("names");
    const stored = {
      yScale: "log",
      yMin: 490000,
      yMax: 770000,
      seriesSettings: {
        revenue: { display: "line" },
        orders: { axis: "right" },
        rate: { axis: "own", display: "area" },
      },
    };
    const drawn = await draw("combo", result, stored);
    expect(drawn.changed).toEqual([]);
    expect(drawn.drawing.issues).toMatchObject([{ reason: "cut-off", rows: 1, column: "revenue" }]);
    const read = readDrawing(render(drawn.drawing, result));
    expect(axisMap(read, 1)?.(read.plots[0]?.y1 ?? 0)).toBeCloseTo(0);
  });

  it("writes the axis, its values and the full tooltip in the description and exported picture", async () => {
    const result = sales("names");
    const picture = drawPicture(
      await registry.load("combo"),
      "combo",
      result,
      {},
      { title: "Sales", theme: "light", locale: "en-US" },
    );
    expect(picture.svg).toContain("Conversion (axis Conversion): 3 points, from 12.0% to 30.0%");
    expect(picture.svg).toContain("<title>A\nConversion: 25.0%</title>");
    expect(picture.svg.match(/transform="rotate\(-?90 /g)).toHaveLength(3);
  });

  it.each([
    [140, ["Conversion"]],
    [120, ["Conversion", "right"]],
    [100, ["Conversion", "right", "left"]],
  ] as const)(
    "gives whole axes way at %s pixels, a series' own first, and keeps every value drawn",
    async (width, omitted) => {
      const result = sales("names");
      const size = { width, height: 200 };
      const drawing = (await draw("line", result, {}, { ...staticContext(), ...size }))
        .drawing as ChartDrawing;
      const { reports, items } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
      const report = reports[0];
      if (!report) throw new Error("No report");
      expect(report.omittedAxes).toEqual(omitted);
      expect(omissionNotices(report, drawing, result, english()).map((n) => n.text)).toEqual(
        omitted.map((axis) => `The ${axis} axis does not fit. Its values are still shown.`),
      );
      expect(items.filter((item) => item.row !== undefined)).toHaveLength(9);
    },
  );

  it("reports an omitted axis by its series name and still draws its values and tooltips", async () => {
    const result = sales("names");
    const size = { width: 155, height: 200 };
    const stored = { seriesSettings: { rate: { title: "Win rate" } } };
    const drawing = (await draw("line", result, stored, { ...staticContext(), ...size }))
      .drawing as ChartDrawing;
    const { reports, output, items } = renderToSVG(
      { ...drawing.options, ...size },
      { report: "items", tooltip: "title" },
    );
    const report = reports[0];
    if (!report) throw new Error("No report");
    expect(report.omittedAxes).toEqual(["Win rate"]);
    expect(omissionNotices(report, drawing, result, english()).map((n) => n.text)).toEqual([
      "The Win rate axis does not fit. Its values are still shown.",
    ]);
    expect(readDrawing(output).description).toContain('Value axis "Win rate" omitted for width.');
    expect(items.filter((item) => item.markId === "line-Win rate")).toHaveLength(3);
    expect(output).toContain("Win rate: 25.0%");
    const picture = drawPicture(await registry.load("line"), "line", result, stored, {
      title: "Sales",
      theme: "light",
      locale: "en-US",
      ...size,
    });
    expect(picture.notices.map((notice) => notice.text)).toContain(
      "The Win rate axis does not fit. Its values are still shown.",
    );
  });

  it("keeps namesakes distinct even if the chart reserves their name", async () => {
    const result = sales("months");
    const stored = {
      seriesSettings: {
        rate: { axis: "own", title: "right" },
        orders: { axis: "own", title: "right" },
      },
    };
    const drawing = (await draw("combo", result, stored)).drawing as ChartDrawing;
    const read = readDrawing(render(drawing, result));
    expect(read.description).toContain("axis right (2)");
    expect(read.description).toContain("axis right (3)");
  });

  it("says that an unknown stored choice is invalid, and keeps split measures together", async () => {
    const rejected = await draw("line", sales("names"), {
      seriesSettings: { rate: { axis: "fourth" } },
    });
    expect(rejected.issues).toMatchObject([
      {
        reason: "invalid",
        message: "Axis of Conversion could not be used as saved; it is automatic.",
      },
    ]);
    const split = (
      await draw("line", measures([1, 10, 100], true), { seriesSettings: { m1: { axis: "own" } } })
    ).drawing as ChartDrawing;
    expect(split.options.yAxes).toBeUndefined();
    expect(split.options.marks).toHaveLength(1);
    expect(split.series.every((one) => !one.controls?.includes("axis"))).toBe(true);
  });
});
