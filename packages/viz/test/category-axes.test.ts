import { estimateText } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { chartToSVG, type StoredSettings } from "../src/index.ts";
import { readDrawing, type Writing } from "./drawn.ts";
import { chartOf, draw, staticContext } from "./helpers.ts";

/**
 * The names along an axis of categories: every one is written while its
 * band has room for a line, whatever chart draws it, and the plot keeps
 * most of the drawing.
 */

const SHORT = ["Paid", "Shipped", "Returned", "Pending", "Cancelled", "Refunded"];
const some = (count: number, names: readonly string[] = SHORT) =>
  Array.from({ length: count }, (_, at) => {
    const name = names[at % names.length] ?? "";
    return at < names.length ? name : `${name} ${Math.floor(at / names.length) + 1}`;
  });

const PHONE = { width: 343, height: 260 };
const CARD = { width: 370, height: 260 };
const HALF = { width: 560, height: 300 };
const WHOLE = { width: 1130, height: 300 };

const NAME = { name: "status", displayName: "Status", baseType: "string" } as const;
const SECOND = { name: "team", displayName: "Team", baseType: "string" } as const;
const amount = (name: string) =>
  ({
    name,
    displayName: name === "total" ? "Total" : "Count",
    baseType: "float",
    kind: "aggregation",
    additive: true,
  }) as const;

/** Each name's `rows` rows, with two amounts and a second name. */
const table = (names: readonly string[], rows = 1) =>
  fixtures.makeResult(
    [NAME, SECOND, amount("total"), amount("count")],
    names.flatMap((name, at) =>
      Array.from({ length: rows }, (_, row): [string, string, number, number] => [
        name,
        `Team ${row}`,
        48_000 - at * 100 - row,
        at + row + 1,
      ]),
    ),
  );

/** A drawing's names beside and under its plot, and how the two share it. */
async function names(
  type: string,
  given: readonly string[],
  size: { width: number; height: number },
  settings: StoredSettings = {},
  rows = 1,
) {
  const context = { ...staticContext(), ...size };
  const { drawing } = await draw(type, table(given, rows), settings, context);
  const read = readDrawing(chartToSVG(chartOf(drawing), size));
  const plot = read.plots[0];
  if (plot === undefined) throw new Error("no plot");
  const outside = read.writings.filter((each) => each.plot === undefined && each.axis && !each.own);
  const under = outside.filter((each) => each.y > plot.y1);
  const beside = outside.filter((each) => each.anchor === "end" && each.y <= plot.y1 + 2);
  return { under, beside, plot, texts: outside.map((each) => each.text.replaceAll("\n", " ")) };
}
const written = (each: readonly Writing[]) => each.map(({ text }) => text.replaceAll("\n", " "));

describe("every chart along an axis of categories names each of them", () => {
  /** Each chart, with what makes it draw a grouping of names, and how many rows a name has. */
  const CHARTS: [string, StoredSettings, number][] = [
    ["bar", { x: "status", y: ["total"], series: null }, 1],
    ["row", { x: "status", y: ["total"], series: null }, 1],
    ["line", { x: "status", y: ["total"], series: null }, 1],
    ["area", { x: "status", y: ["total"], series: null }, 1],
    ["combo", { x: "status", y: ["total", "count"] }, 1],
    ["waterfall", { x: "status", y: "total" }, 1],
    ["boxplot", { x: "status", y: "total" }, 5],
    ["violin", { x: "status", y: "total" }, 5],
    ["heatmap", { x: "status", y: "team", color: "total" }, 2],
    ["heatmap", { x: "team", y: "status", color: "total" }, 2],
  ];
  for (const [type, settings, rows] of CHARTS) {
    it(`${type}, of ${settings.x} along x, on a phone`, async () => {
      const twelve = some(12);
      const { texts } = await names(type, twelve, PHONE, settings, rows);
      expect(twelve.filter((name) => !texts.includes(name))).toEqual([]);
    });
  }
});

describe("the names under a plot", () => {
  const turn = (each: readonly Writing[]) => new Set(each.map(({ turned }) => turned));

  it("lie flat where they fit, stand on lines where those do, and are turned where neither does", async () => {
    const flat = await names("bar", some(3), CARD);
    expect(written(flat.under)).toEqual(some(3));
    expect(turn(flat.under)).toEqual(new Set([false]));

    const long = ["Household goods", "Office supplies", "Outdoor furniture", "Garden tools"];
    const lines = await names("bar", long, CARD);
    expect(written(lines.under)).toEqual(long);
    expect(turn(lines.under)).toEqual(new Set([false]));
    expect(lines.under.every(({ text }) => text.includes("\n"))).toBe(true);

    const turned = await names("bar", some(12), CARD);
    expect(written(turned.under)).toEqual(some(12));
    expect(turn(turned.under)).toEqual(new Set([true]));
  });

  it("take more of the height rather than leave any out, where bands are too narrow to cut them short", async () => {
    const middling = ["Kitchen appliances", "Garden furniture", "Books", "Sports equipment"];
    const { under, plot } = await names("bar", some(12, middling), CARD, {
      y: ["total"],
      series: null,
    });
    expect(written(under)).toEqual(some(12, middling));
    expect(plot.y1 - plot.y0).toBeGreaterThanOrEqual(CARD.height * 0.4);
  });

  it("are never written past the drawing's edge", async () => {
    const long = some(12, ["Household and garden equipment, imported", "Books", "Toys"]);
    const { under } = await names("bar", long, PHONE);
    expect(under.length).toBeGreaterThan(0);
    for (const { text, x } of under) {
      const half = estimateText(text, "12px sans-serif") / 2;
      expect(x - half).toBeGreaterThanOrEqual(0);
      expect(x + half).toBeLessThanOrEqual(PHONE.width);
    }
  });

  it("end in an ellipsis where they are too long to stand whole either way", async () => {
    const long = [
      "Household and garden equipment, imported by the wholesale team from abroad",
      "Books",
      "Professional kitchen appliances and spare parts for restaurants and hotels",
      "Toys",
    ];
    const { under } = await names("bar", long, HALF);
    expect(under).toHaveLength(4);
    for (const [at, text] of written(under).entries()) {
      if (at % 2 === 1) expect(text).toBe(long[at]);
      else {
        expect(text.endsWith("…")).toBe(true);
        expect(long[at]?.startsWith(text.slice(0, -1).trimEnd())).toBe(true);
      }
    }
    // None reaches the next.
    const ends = under.map(({ text, x }) => {
      const width = Math.max(
        ...text.split("\n").map((line) => estimateText(line, "12px sans-serif")),
      );
      return [x - width / 2, x + width / 2] as const;
    });
    for (const [at, [from]] of ends.entries()) {
      if (at > 0) expect(from).toBeGreaterThan(ends[at - 1]?.[1] ?? 0);
    }
  });

  it("are left out only where bands are thinner than a line, and evenly", async () => {
    expect((await names("bar", some(40), WHOLE)).under).toHaveLength(40);
    for (const [count, size] of [
      [40, CARD],
      [200, HALF],
      [200, WHOLE],
    ] as const) {
      const given = some(count);
      const shown = written((await names("bar", given, size)).under);
      const every = given.indexOf(shown[1] ?? "");
      expect(shown).toEqual(given.filter((_, at) => at % every === 0));
      // As many as have a line of 13 pixels each.
      expect(every).toBeLessThanOrEqual(Math.ceil((13 * count) / (size.width - 80)));
    }
  });

  it("leave the plot most of the height, under a legend and titles too", async () => {
    const long = some(8, ["Reconditioned", "Internationally", "Misclassified", "Undeliverable"]);
    for (const size of [PHONE, CARD, HALF, { width: 360, height: 220 }]) {
      const drawn: [StoredSettings, number][] = [
        [{ series: null }, 1],
        [{ x: "status", y: ["total"], series: "team", stack: "stacked" }, 4],
      ];
      for (const [settings, rows] of drawn) {
        const { under, plot } = await names("bar", long, size, settings, rows);
        expect(under.length).toBeGreaterThan(1);
        expect(plot.y1 - plot.y0).toBeGreaterThanOrEqual(size.height * 0.4 - 8);
      }
    }
  });

  it("are not written where the axis is not shown", async () => {
    const { under } = await names("bar", some(5), CARD, { showXAxis: false });
    expect(under).toEqual([]);
  });
});
