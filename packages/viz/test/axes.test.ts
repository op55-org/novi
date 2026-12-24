import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type ChartDrawing,
  drawPicture,
  english,
  membersOf,
  omissionNotices,
  resultStats,
  type StoredSettings,
  shownWhen,
} from "../src/index.ts";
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
      { name: "revenue", baseType: "float", kind: "aggregation" },
      { name: "orders", baseType: "integer", kind: "aggregation" },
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
  const goals: {
    name: string;
    type?: string;
    y: string[];
    goal: number;
    goalFor?: string;
    series?: Record<string, { axis: string }>;
    /** The measure the goal is drawn for (none where all share one axis), and the axis it reads on. */
    reads: [measure: string | null, axis: "left" | "right" | "Conversion"];
    /** The goal as the picture's description writes it. */
    written: string;
    /** Said where the goal was set for a measure the chart does not draw. */
    said?: string;
  }[] = [
    {
      name: "one measure",
      y: ["revenue"],
      goal: 600000,
      reads: ["revenue", "left"],
      written: "600,000",
    },
    {
      name: "one measure, another stored",
      y: ["revenue"],
      goal: 600000,
      goalFor: "orders",
      reads: ["revenue", "left"],
      written: "600,000",
      said: "The goal was set for Orders; it is drawn for Revenue.",
    },
    {
      name: "two, unset",
      y: ["revenue", "rate"],
      goal: 600000,
      reads: ["revenue", "left"],
      written: "600,000",
    },
    {
      name: "two, the second's",
      y: ["revenue", "rate"],
      goal: 0.15,
      goalFor: "rate",
      reads: ["rate", "right"],
      written: "15.0%",
    },
    {
      name: "two, unset, the first on the right",
      y: ["rate", "revenue"],
      goal: 0.15,
      reads: ["rate", "right"],
      written: "15.0%",
    },
    {
      name: "two on the shared axes by choice, the first on the right",
      y: ["orders", "revenue"],
      goal: 350,
      series: { orders: { axis: "right" } },
      reads: ["orders", "right"],
      written: "350",
    },
    {
      name: "three, unset",
      y: three,
      goal: 600000,
      reads: ["revenue", "left"],
      written: "600,000",
    },
    {
      name: "three, the left's",
      y: three,
      goal: 600000,
      goalFor: "revenue",
      reads: ["revenue", "left"],
      written: "600,000",
    },
    {
      name: "three, the right's",
      y: three,
      goal: 350,
      goalFor: "orders",
      reads: ["orders", "right"],
      written: "350",
    },
    {
      name: "three, the own axis'",
      y: three,
      goal: 0.15,
      goalFor: "rate",
      reads: ["rate", "Conversion"],
      written: "15.0%",
    },
    {
      name: "three, unset, the first on its own axis",
      y: ["rate", "orders", "revenue"],
      goal: 0.15,
      reads: ["rate", "Conversion"],
      written: "15.0%",
    },
    {
      name: "a measure the chart no longer draws",
      y: ["revenue", "rate"],
      goal: 350,
      goalFor: "orders",
      reads: ["revenue", "left"],
      written: "350",
      said: "The goal was set for Orders; it is drawn for Revenue.",
    },
    {
      name: "a measure the results no longer have",
      y: three,
      goal: 350,
      goalFor: "items",
      reads: ["revenue", "left"],
      written: "350",
      said: "The goal was set for items; it is drawn for Revenue.",
    },
    {
      name: "bars share one axis",
      type: "bar",
      y: ["revenue", "orders"],
      goal: 350,
      goalFor: "orders",
      reads: [null, "left"],
      written: "350",
    },
  ];
  for (const { name, type = "line", y, goal, goalFor, series, reads, written, said } of goals) {
    it(`draws a goal for its measure, on that measure's axis: ${name}`, async () => {
      const result = sales("names");
      const stored = {
        y,
        goal,
        goalLabel: "Target",
        ...(goalFor === undefined ? {} : { goalFor }),
        ...(series === undefined ? {} : { seriesSettings: series }),
      };
      const drawn = await draw(type, result, stored);
      const drawing = drawn.drawing as ChartDrawing;
      const [measure, axis] = reads;
      expect((drawn.settings as { goalFor: string | null }).goalFor).toBe(measure);
      const rule = drawing.options.marks.find((mark) => mark.spec?.id === "goal")?.spec;
      expect((rule as { axis?: string } | undefined)?.axis ?? "left").toBe(axis);
      // The line stands at the goal against the ticks of that axis, and no other.
      const svg = render(drawing, result);
      const read = readDrawing(svg);
      const map = axisMap(read, axis === "Conversion" ? 1 : axis);
      if (!map) throw new Error(`No ticks on ${axis}`);
      const at = read.writings.find((word) => word.text === "Target")?.y;
      if (at === undefined) throw new Error("The goal's name is not written");
      const pixel = (goal - map(0)) / (map(1) - map(0));
      expect(Math.abs(at - pixel)).toBeLessThan(20);
      // Its value is written as that axis writes its measure's.
      expect(svg).toContain(`Rule: Target (y ${written}).`);
      expect(
        drawn.changed.filter((issue) => issue.key === "goalFor").map((issue) => issue.message),
      ).toEqual(said === undefined ? [] : [said]);
    });
  }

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
