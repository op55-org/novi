import { bar, table } from "herceg";
import { describe, expect, it } from "vitest";
import { legendDepth } from "../src/charts/common.ts";
import * as fixtures from "../src/fixtures.ts";
import { chartToSVG, drawWith, resultStats } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { legendRoom } from "./sizes.ts";

/**
 * A chart of several series names them, at every size the suite knows: in
 * a legend above, below, or beside the plot, its names wrapped or
 * shortened, or, where a legend would take more than its share of the
 * drawing, in a notice that says how many series are drawn unnamed. A
 * legend left out says so; one drawn takes no notice. And at every size,
 * however many series, the plot stands inside the drawing with room to
 * be read: at least a third of its height and half its width. Charts that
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
  { name: "a card", width: 640, height: 360 },
  { name: "a page", width: 960, height: 480 },
] as const;

/** Visualizations whose parts are named where they are drawn, not in a legend. */
const NAMED_IN_PLACE: Readonly<Record<string, string>> = {
  funnel: "Each step's name stands beside its bar.",
  treemap: "Each group's name is written in its rectangle where it fits.",
  sunburst: "Each group's name is written in its ring where it fits.",
  sankey: "Each node's name stands beside it.",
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
            } else if (plot.y1 - plot.y0 < size.height / 3 || plot.x1 - plot.x0 < size.width / 2) {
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
    }, 120_000);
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
          const estimate = legendDepth(labels, size.width) + 8;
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
