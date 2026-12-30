import { bar, table } from "herceg";
import { describe, expect, it } from "vitest";
import { legendDepth } from "../src/charts/common.ts";
import * as fixtures from "../src/fixtures.ts";
import { chartToSVG, drawWith, resultStats, type StoredSettings } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, fixtureResults, interactiveContext, registry, staticContext } from "./helpers.ts";
import { drawingFaults } from "./read.ts";
import { legendRoom } from "./sizes.ts";

/**
 * A chart of several series names them, at every size the suite knows: in
 * a legend above, below, or beside the plot, its names wrapped or
 * shortened, or, where a legend would take more than its share of the
 * drawing, in a notice that says how many series are drawn unnamed. A
 * legend left out says so; one drawn takes no notice. And at every size,
 * however many series, the plot stands inside the drawing with room to
 * be read: at least a quarter of its height and half its width. Charts that
 * name their parts in place are named here with how they do. Besides the
 * fixtures, each chart that fits is drawn with 2, 20, and 200 series.
 */

/**
 * A card on a phone (its width less the page's gutters), the smallest
 * dashboard card's drawing, a card expanded on a phone, a card, and a
 * question's page.
 */
const SIZES = [
  { name: "a phone", width: 343, height: 260 },
  { name: "the smallest card", width: 240, height: 160 },
  { name: "a card expanded on a phone", width: 358, height: 540 },
  { name: "a narrow card", width: 360, height: 220 },
  { name: "a wide short card", width: 640, height: 220 },
  { name: "a card", width: 640, height: 360 },
  { name: "a page", width: 960, height: 480 },
] as const;

/** Visualizations whose parts are named where they are drawn, not in a legend. */
const NAMED_IN_PLACE: Readonly<Record<string, string>> = {
  funnel: "Each step's name stands beside its bar.",
  treemap: "Each group's name is written in its rectangle where it fits.",
  sunburst: "Each group's name is written in its ring where it fits.",
  sankey: "Each node's name stands beside it.",
  tree: "Each group's name stands beside its point where it fits.",
};

/** Whether a legend's entry names a series: its name, or the start of it cut short with "…". */
const names = (entry: string, label: string) =>
  entry === label || (entry.endsWith("…") && label.startsWith(entry.slice(0, -1)));

/** Two places, each split into `count` series named "Series 0" and on, and a measure. */
export function manySeries(count: number) {
  return fixtures.makeResult(
    [
      { name: "place", displayName: "Place", baseType: "string" },
      { name: "series", displayName: "Series", baseType: "string" },
      {
        name: "amount",
        displayName: "Amount",
        baseType: "float",
        kind: "aggregation",
        additive: true,
      },
    ],
    Array.from({ length: count * 2 }, (_, row) => [
      `Place ${row % 2}`,
      `Series ${Math.floor(row / 2)}`,
      row + 1,
    ]),
  );
}

describe("a chart of several series, at every size", () => {
  const results = () => [
    ...fixtureResults(),
    ...[2, 20, 200].map((count) => ({ name: `${count} series`, result: manySeries(count) })),
  ];
  for (const definition of registry.list()) {
    it(`${definition.id} names each of its series or says it does not, and keeps its plot in the drawing`, async () => {
      const implementation = await definition.load();
      const faults: string[] = [];
      let checked = 0;
      for (const { name, result } of results()) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        for (const size of SIZES) {
          const context = { ...staticContext(), width: size.width, height: size.height };
          let drawn: ReturnType<typeof drawWith>;
          try {
            drawn = drawWith(implementation, definition.id, result, {}, context, stats);
          } catch {
            // What it refuses, the suite holds.
            continue;
          }
          const { drawing } = drawn;
          if (drawing.kind !== "chart") continue;
          const where = `${name} on ${size.name}`;
          const read = readDrawing(chartToSVG(drawing, size));
          // The plot inside the drawing, with room to be read.
          for (const plot of read.plots) {
            const inside =
              plot.x0 >= -0.5 &&
              plot.y0 >= -0.5 &&
              plot.x1 <= size.width + 0.5 &&
              plot.y1 <= size.height + 0.5;
            if (!inside) {
              faults.push(
                `${where}: its plot (${Math.round(plot.y0)} to ${Math.round(plot.y1)}) is outside the drawing`,
              );
            } else if (
              plot.y1 - plot.y0 < Math.floor(size.height / 4) ||
              plot.x1 - plot.x0 < size.width / 2
            ) {
              faults.push(
                `${where}: its plot is ${Math.round(plot.x1 - plot.x0)} by ${Math.round(plot.y1 - plot.y0)}`,
              );
            }
          }
          if (drawing.series.length < 2 || NAMED_IN_PLACE[definition.id] !== undefined) continue;
          checked++;
          // A scale's legend draws its swatches as paths, which the reading does not take for swatches: its names are read as texts outside the plot.
          const entries = [...read.legend, ...read.labels].map((entry) => entry.text);
          const unnamed = drawing.series.filter(
            (series) => !entries.some((entry) => names(entry, series.label)),
          );
          const said = (drawing.issues ?? []).find((issue) => issue.reason === "unnamed");
          if (unnamed.length > 0 && said === undefined) {
            faults.push(
              `${where}: ${unnamed.length} series unnamed (${unnamed[0]?.label}), and nothing says so`,
            );
          }
          if (said !== undefined && read.legend.length > 0) {
            faults.push(`${where}: it says its series are unnamed, and draws a legend`);
          }
        }
      }
      expect(faults).toEqual([]);
      if (checked === 0) expect(definition.id).toBeTypeOf("string");
    });
  }
});

describe("Novi's estimate of a legend's depth", () => {
  it("is Herceg's own layout of it, drawn without a page", () => {
    const faults: string[] = [];
    for (const count of [2, 3, 5, 8, 12, 20, 40]) {
      for (const length of [3, 9, 24]) {
        const labels = Array.from(
          { length: count },
          (_, index) => `${"Name".padEnd(length, "x")} ${index}`,
        );
        for (const size of SIZES) {
          const drawing = {
            kind: "chart" as const,
            options: {
              marks: [
                bar(table({ x: labels, y: labels.map((_, index) => index + 1) }), {
                  x: "x",
                  y: "y",
                  series: "x",
                }),
              ],
            },
            series: [],
            marks: {},
            truncated: false,
          };
          const { legend } = legendRoom(drawing, size);
          // Herceg's measure is of the legend and its 8 px gap to the plot.
          const estimate = legendDepth(labels, size) + 8;
          if (Math.abs(estimate - legend) > 1) {
            faults.push(
              `${count} names of ${length} at ${size.width}: estimated ${estimate}, laid out ${Math.round(legend)}`,
            );
          }
        }
      }
    }
    expect(faults).toEqual([]);
  });
});

it("lets a legend whose entries a finger presses take half the room of a drawing of any height, and no more", async () => {
  const legend = async (
    count: number,
    height: number,
    touch: boolean,
    xTitle?: string,
    result = manySeries(count),
  ) => {
    // Titles are drawn from 360 pixels across.
    const context = { ...interactiveContext(), width: xTitle ? 360 : 343, height, touch };
    const settings = { x: "place", series: "series", ...(xTitle ? { xTitle } : {}) };
    const { drawing } = await draw("bar", result, settings, context);
    if (drawing.kind !== "chart") throw new Error("not a chart");
    return {
      named: drawing.options.legend !== false,
      said: drawing.issues?.map(({ reason }) => reason),
    };
  };
  const named = { named: true, said: [] };
  const unnamed = { named: false, said: ["unnamed"] };
  // Three rows of names: 61 pixels, and 88 under a finger, of the 179 a card has.
  expect(await legend(12, 215, false)).toEqual(unnamed);
  expect(await legend(12, 215, true)).toEqual(named);
  expect(await legend(12, 205, true)).toEqual(unnamed);
  // A title of three lines under the plot takes two more of 15 than one of one.
  expect(await legend(12, 240, true, "Place")).toEqual(named);
  expect(await legend(12, 240, true, "Town\nCounty\nCountry")).toEqual(unnamed);
  // Eleven rows: 213, and 312 under a finger, of an expanded card's 464.
  expect(await legend(36, 500, false)).toEqual(named);
  expect(await legend(36, 500, true)).toEqual(unnamed);
  // Colors of bars, which hide nothing when pressed, keep their text's height under a finger too.
  const colors = Array.from({ length: 12 }, (_, i) => [`Place ${i}`, `Series ${i}`, i + 1]);
  const { columns } = manySeries(1);
  expect(await legend(12, 205, true, undefined, fixtures.makeResult([...columns], colors))).toEqual(
    named,
  );
});

/**
 * A size never changes what a number says, only how much of it fits: a
 * tile reads the same value at every size the suite knows, a value that
 * is not zero is never written as zero, and two values a trend compares
 * are never written alike where they differ. The values: the smallest a
 * double holds near zero, both signs, digits past the third, large ones
 * shortened, and a value just under a thousand, which is not.
 */
describe("a tile at every size", () => {
  const AMOUNT = {
    name: "amount",
    displayName: "Amount",
    baseType: "float",
    kind: "aggregation",
    additive: true,
  } as const;
  const VALUES = [1e-12, -1e-12, 0.000123456, 999.95, 12_345_678.9, -12_345_678.9, 1e15];
  const one = (value: number) => fixtures.makeResult([AMOUNT], [[value]]);
  const two = (before: number, now: number) =>
    fixtures.makeResult(
      [{ name: "month", displayName: "Month", baseType: "datetime", unit: "month" }, AMOUNT],
      [
        [Date.UTC(2026, 0, 1), before],
        [Date.UTC(2026, 1, 1), now],
      ],
    );
  const PAIRS: [number, number][] = [
    [1e-12, 2e-12],
    [1_234_000, 1_236_000],
    [-0.5, 0.5],
    [1000, 1000.000001],
  ];
  const cases: { id: string; result: ReturnType<typeof one>; settings: StoredSettings }[] = [
    ...VALUES.map((value) => ({ id: "number", result: one(value), settings: {} })),
    ...VALUES.map((value) => ({ id: "progress", result: one(value), settings: { goal: 1 } })),
    ...[0.0000001, 0.999999, 1.0000001].map((value) => ({
      id: "progress",
      result: one(value),
      settings: { goal: 1 },
    })),
    ...PAIRS.map(([before, now]) => ({
      id: "trend",
      result: two(before, now),
      settings: { sparkline: false },
    })),
  ];

  for (const { id, result, settings } of cases) {
    const values = result.data.at(-1);
    it(`${id} of ${JSON.stringify(values)} says it at every size`, async () => {
      const implementation = await registry.load(id);
      for (const size of SIZES) {
        const context = { ...staticContext(), width: size.width, height: size.height };
        const drawn = drawWith(implementation, id, result, settings, context, resultStats(result));
        expect(drawingFaults(drawn.drawing, result, settings), size.name).toEqual([]);
      }
    });
  }
});

for (const type of ["map", "scatter"]) {
  it(`${type} names the colors and explains any missing size key`, async () => {
    const implementation = await registry.load(type);
    const faults: string[] = [];
    for (const [label, prefix, count] of [
      ["Customers who made a purchase in this particular region", "", 2],
      ["Size", "Customers living in this region: ", 2],
      ["Size", "", 8],
      ["Size", "", 2],
    ] as const) {
      const regions =
        count === 2
          ? ["North", "South"]
          : Array.from({ length: count }, (_, i) => `A very long division called ${i}`);
      const result = fixtures.makeResult(
        [
          { name: "region", baseType: "string" },
          { name: "latitude", baseType: "float", semanticType: "latitude" },
          { name: "longitude", baseType: "float", semanticType: "longitude" },
          {
            name: "size",
            displayName: label,
            baseType: "float",
            kind: "aggregation",
            additive: true,
            display: { format: { number: ".0f", prefix } },
          },
        ],
        regions.map((region, i) => [region, 51 - i, i * 2, 100 + 240 * i]),
      );
      for (const legend of ["right", "top", "bottom"])
        for (const size of SIZES) {
          const { drawing } = drawWith(
            implementation,
            type,
            result,
            {
              ...(type === "scatter" ? { x: "latitude", y: "longitude" } : {}),
              legend,
              color: "region",
              size: "size",
            },
            { ...staticContext(), ...size },
          );
          if (drawing.kind !== "chart") throw new Error("Expected a chart");
          const texts = readDrawing(chartToSVG(drawing, size)).writings.map((item) => item.text);
          const where = `${size.name}, ${legend}, ${count} colors, ${label} ${prefix}`;
          const missing = regions.some((region) => !texts.some((text) => names(text, region)));
          const announced = (reason: string) =>
            drawing.issues?.some((issue) => issue.reason === reason) ?? false;
          if (missing !== announced("unnamed")) faults.push(`${where} mismatched series names`);
          if (texts.includes(label) === announced("size-key"))
            faults.push(`${where} mismatched size title`);
          if (count === 2 && missing && size.width >= 360)
            faults.push(`${where} lost two short names`);
          if (
            size.width === 960 &&
            label === "Size" &&
            !prefix &&
            count === 2 &&
            !texts.includes(label)
          )
            faults.push(`${where} lost a short key with room`);
        }
    }
    expect(faults).toEqual([]);
  });
}
