import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { createPivotGridModel } from "herceg/grid/pivot";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type ChartDrawing,
  chartToSVG,
  clickedValues,
  type Drawing,
  EMPTY,
  emptyColor,
  type MarkInfo,
  pivotCellClick,
  pivotModelOptions,
  type StoredSettings,
  toHercegTable,
} from "../src/index.ts";
import { draw, itemClick, render, rowWhere, staticContext } from "./helpers.ts";

/**
 * Every row of a result is drawn, or the drawing says how many were not
 * and why. The known case: a grouping whose rows with no value are the
 * largest group. Databases return that group for every grouping of a
 * column with missing values.
 */

const CATEGORY = { name: "category", displayName: "Category", baseType: "string" } as const;
const TOTAL = {
  name: "total",
  displayName: "Total",
  baseType: "float",
  kind: "aggregation",
  additive: true,
} as const;

/** `category, total`: Kitchen 100, no category 250, Books 50. */
const knownCase = (encoding: "string" | "dict" = "string") =>
  fixtures.makeResult(
    [{ ...CATEGORY, encoding }, TOTAL],
    [
      ["Kitchen", 100],
      [null, 250],
      ["Books", 50],
    ],
  );

function chart(drawing: Drawing): ChartDrawing {
  if (drawing.kind !== "chart") throw new Error(`drew a ${drawing.kind}, not a chart`);
  return drawing;
}

function mark(drawing: ChartDrawing, id: string): MarkInfo {
  const found = drawing.marks[id];
  if (!found) throw new Error(`no mark ${id}`);
  return found;
}

/** The sum of a measure over a mark's rows. */
function total(info: MarkInfo, measure: string): number {
  let sum = 0;
  const values = info.table.numbers(measure);
  for (let row = 0; row < info.table.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (Number.isFinite(value)) sum += value;
  }
  return sum;
}

/** The texts a chart's static SVG writes. */
function texts(drawing: ChartDrawing): string[] {
  const svg = chartToSVG(drawing, { width: 640, height: 360 });
  return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1] ?? "");
}

/** A click on the item of the empty group, read as the page reads it. */
function clickEmpty(result: ResultSet, drawing: ChartDrawing, id: string, field: string) {
  const info = mark(drawing, id);
  const row = rowWhere(info.table, { [field]: EMPTY });
  return clickedValues(
    itemClick(info.table, { markId: id, row, groups: [{ field, value: EMPTY }] }),
    { result, drawing },
  );
}

describe("a missing key of a grouping", () => {
  for (const encoding of ["string", "dict"] as const) {
    it(`is a bar of its own, "(empty)", last, in a neutral color, clicked as no value (${encoding})`, async () => {
      const result = knownCase(encoding);
      for (const type of ["bar", "row"]) {
        const drawn = await draw(type, result);
        const drawing = chart(drawn.drawing);
        const bar = mark(drawing, "bar");
        expect(total(bar, "total")).toBe(400);
        expect(texts(drawing), type).toContain("(empty)");
        expect(drawing.issues).toEqual([]);
        // The empty bar is gray; the others keep the series' color.
        const scale = drawing.options.scales?.color;
        expect(scale && "map" in scale ? scale.map : {}).toMatchObject({
          [EMPTY]: emptyColor("light"),
          Kitchen: drawing.series[0]?.color,
        });
        expect(clickEmpty(result, drawing, "bar", "category")).toEqual([
          { column: "category", value: null },
          { column: "total", value: 250 },
        ]);
      }
    });
  }

  it("comes after the named groups, unless the bars are sorted by value", async () => {
    const result = knownCase();
    const asGiven = chart((await draw("bar", result)).drawing);
    expect(asGiven.options.x && "domain" in asGiven.options.x).toBe(false);
    const sorted = chart((await draw("bar", result, { sort: "descending" })).drawing);
    expect(sorted.options.x?.domain).toEqual([EMPTY, "Kitchen", "Books"]);
  });

  it("is a slice of a pie, counted in its total", async () => {
    const result = knownCase();
    const drawing = chart((await draw("pie", result)).drawing);
    expect(drawing.series).toContainEqual({
      key: EMPTY,
      settingKey: '[null,"(empty)"]',
      label: "(empty)",
      color: emptyColor("light"),
    });
    expect(total(mark(drawing, "pie"), "total")).toBe(400);
    // The donut's middle writes the whole: 400, not 150.
    expect(texts(drawing)).toContain("400");
    expect(texts(drawing)).not.toContain("150");
    expect(clickEmpty(result, drawing, "pie", "category")).toEqual([
      { column: "category", value: null },
      { column: "total", value: 250 },
    ]);
  });

  it("is a step of a funnel and a rectangle of a treemap", async () => {
    const result = knownCase();
    for (const type of ["funnel", "treemap"]) {
      const drawing = chart((await draw(type, result)).drawing);
      expect(total(mark(drawing, type), "total")).toBe(400);
      expect(texts(drawing).join(" ")).toContain("(empty)");
      expect(clickEmpty(result, drawing, type, "category")).toEqual([
        { column: "category", value: null },
        { column: "total", value: 250 },
      ]);
    }
  });

  it("is a point of a line along the groupings, and a spoke of a radar", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, TOTAL],
      [
        ["Kitchen", 100],
        [null, 250],
        ["Books", 50],
        ["Toys", 70],
      ],
    );
    for (const [type, id] of [
      ["line", "line"],
      ["area", "area"],
      ["radar", "radar"],
    ] as const) {
      const drawing = chart((await draw(type, result)).drawing);
      expect(total(mark(drawing, id), "total"), type).toBe(470);
      expect(texts(drawing).join(" "), type).toContain("(empty)");
      expect(clickEmpty(result, drawing, id, "category")[0]).toEqual({
        column: "category",
        value: null,
      });
    }
  });

  it("is a series of a split, in a neutral color, named in the legend", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "status", displayName: "Status", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Paid", 10],
        ["Kitchen", null, 20],
        ["Books", "Paid", 30],
        ["Books", null, 40],
      ],
    );
    const drawing = chart((await draw("bar", result, { series: "status" })).drawing);
    expect(drawing.series).toContainEqual({
      key: EMPTY,
      settingKey: '[null,"(empty)"]',
      label: "(empty)",
      color: emptyColor("light"),
    });
    expect(drawing.series.at(-1)?.key).toBe(EMPTY);
    expect(total(mark(drawing, "bar"), "total")).toBe(100);
    const info = mark(drawing, "bar");
    const row = rowWhere(info.table, { category: "Books", status: EMPTY });
    const click = itemClick(info.table, {
      markId: "bar",
      row,
      groups: [
        { field: "category", value: "Books" },
        { field: "status", value: EMPTY },
      ],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "category", value: "Books" },
      { column: "status", value: null },
      { column: "total", value: 40 },
    ]);
  });

  it("is a group at any level of a sunburst", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "product", displayName: "Product", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Kettle", 10],
        ["Kitchen", null, 20],
        [null, "Lamp", 30],
        [null, null, 40],
      ],
    );
    const drawing = chart((await draw("sunburst", result)).drawing);
    expect(total(mark(drawing, "sunburst"), "total")).toBe(100);
    expect(drawing.series.map((entry) => entry.label)).toEqual(["Kitchen", "(empty)"]);
    expect(drawing.issues).toEqual([]);
  });

  it("is a band of a heatmap's axes", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "status", displayName: "Status", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Paid", 10],
        [null, "Paid", 20],
        ["Kitchen", null, 30],
      ],
    );
    const drawing = chart((await draw("heatmap", result)).drawing);
    const info = mark(drawing, "heatmap");
    expect(info.table.length).toBe(3);
    expect(texts(drawing).filter((text) => text === "(empty)")).toHaveLength(2);
    const row = rowWhere(info.table, { category: EMPTY });
    const click = itemClick(info.table, {
      markId: "heatmap",
      row,
      groups: [
        { field: "category", value: EMPTY },
        { field: "status", value: "Paid" },
      ],
    });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "category", value: null },
      { column: "status", value: "Paid" },
      { column: "total", value: 20 },
    ]);
  });

  it("is a node of a flow: one where flows start, another where they end", async () => {
    const result = fixtures.makeResult(
      [
        { name: "page", displayName: "Page", baseType: "string" },
        { name: "next", displayName: "Next page", baseType: "string" },
        TOTAL,
      ],
      [
        ["Home", "Cart", 10],
        [null, "Home", 5],
        ["Cart", null, 4],
        [null, null, 2],
      ],
    );
    const drawing = chart((await draw("sankey", result)).drawing);
    // No flow is lost to a cycle through one "(empty)" node.
    expect(drawing.issues).toEqual([]);
    expect(total(mark(drawing, "sankey"), "total")).toBe(21);
    expect(texts(drawing).filter((text) => text.startsWith("(empty)"))).toHaveLength(2);
  });

  it("colors points of a scatter and a map, and names them", async () => {
    const scatter = fixtures.makeResult(
      [
        { name: "x", baseType: "float", kind: "aggregation" },
        { name: "y", baseType: "float", kind: "aggregation" },
        { name: "segment", displayName: "Segment", baseType: "string" },
      ],
      [
        [1, 2, "A"],
        [2, 3, null],
        [3, 1, "A"],
        [4, 5, null],
      ],
    );
    const drawing = chart((await draw("scatter", scatter, { color: "segment" })).drawing);
    expect(drawing.series).toContainEqual({
      key: EMPTY,
      settingKey: '[null,"(empty)"]',
      label: "(empty)",
      color: emptyColor("light"),
    });
    expect(drawing.issues).toEqual([]);
  });

  it("is a row and a column of a pivot, clicked as no value", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "status", displayName: "Status", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Paid", 10],
        [null, "Paid", 20],
        ["Kitchen", null, 30],
        [null, null, 40],
      ],
    );
    const { drawing } = await draw("pivot", result);
    const shown = render(drawing, result);
    expect(shown.split("\n")[0]).toContain("(empty)");
    expect(shown).toMatch(/^\(empty\) \|/m);
    if (drawing.kind !== "pivot") throw new Error("not a pivot");
    const options = pivotModelOptions(drawing, toHercegTable(result));
    const model = createPivotGridModel(options);
    let rowIndex = -1;
    for (let index = 0; index < model.rowCount; index++) {
      const row = model.row(index);
      if (row.kind === "group" && row.key[0] === null) rowIndex = index;
    }
    const cell = pivotCellClick(options.data, model, { rowIndex, column: "category" });
    expect(cell).toEqual({ kind: "pivot-cell", rows: null });
    expect(clickedValues(cell ?? { kind: "pivot-cell", rows: null }, { result, drawing })).toEqual([
      { column: "category", value: null },
    ]);
  });

  it("stays apart from a real value that reads “(empty)”", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, TOTAL],
      [
        ["(empty)", 10],
        [null, 20],
      ],
    );
    const drawing = chart((await draw("bar", result)).drawing);
    const bar = mark(drawing, "bar");
    expect(bar.table.length).toBe(2);
    expect(texts(drawing).filter((text) => text === "(empty)")).toHaveLength(2);
    const real = rowWhere(bar.table, { category: "(empty)" });
    const click = itemClick(bar.table, {
      markId: "bar",
      row: real,
      groups: [{ field: "category", value: "(empty)" }],
    });
    expect(clickedValues(click, { result, drawing })[0]).toEqual({
      column: "category",
      value: "(empty)",
    });
    expect(clickEmpty(result, drawing, "bar", "category")[0]).toEqual({
      column: "category",
      value: null,
    });
  });

  it("is named as the column's missing text where its display gives one", async () => {
    const drawing = chart(
      (
        await draw("pie", knownCase(), {
          columns: { category: { display: { missing: "No category" } } },
        })
      ).drawing,
    );
    expect(drawing.series.find((entry) => entry.key === EMPTY)?.label).toBe("No category");
  });

  it("is named in the context's language", async () => {
    const drawing = chart(
      (
        await draw(
          "pie",
          knownCase(),
          {},
          {
            ...staticContext(),
            translate: (source) => (source === "(empty)" ? "(leer)" : source),
          },
        )
      ).drawing,
    );
    expect(drawing.series.find((entry) => entry.key === EMPTY)?.label).toBe("(leer)");
  });
});

/**
 * Texts that read alike: no value, the empty group's key's own characters,
 * a text beginning with them, and "(empty)" and "null" as a database
 * holds them. Each is named as itself, no value as the empty group.
 */
const ALIKE: readonly (string | null)[] = [null, EMPTY, `${EMPTY}genuine`, "(empty)", "null"];
const NAMED: readonly string[] = ["(empty)", EMPTY, `${EMPTY}genuine`, "(empty)", "null"];

/** `category, region, total`: the five, each in the East, of 10 to 14. */
const alike = (encoding: "string" | "dict") =>
  fixtures.makeResult(
    [
      { ...CATEGORY, encoding },
      { name: "region", displayName: "Region", baseType: "string", encoding },
      TOTAL,
    ],
    ALIKE.map((value, index) => [value, "East", 10 + index]),
  );

/** A count of each text in a list, by text. */
const tally = (list: readonly string[]): Record<string, number> =>
  Object.fromEntries(
    [...new Set(list)].map((text) => [text, list.filter((t) => t === text).length]),
  );

describe("groups that read alike", () => {
  // Each chart that draws a group of a text grouping, and with what settings.
  const charts: [string, StoredSettings][] = [
    ["bar", {}],
    ["row", {}],
    ["line", {}],
    ["area", {}],
    ["pie", {}],
    ["funnel", {}],
    ["treemap", {}],
    ["radar", {}],
    ["waterfall", {}],
    ["heatmap", {}],
    ["sankey", {}],
    ["bar", { x: "region", series: "category" }],
  ];
  for (const encoding of ["string", "dict"] as const) {
    for (const [type, settings] of charts) {
      it(`are five groups of a ${type} ${JSON.stringify(settings)}, each itself (${encoding})`, async () => {
        const result = alike(encoding);
        const drawing = chart((await draw(type, result, settings)).drawing);
        // Drawn and clicked: every item of a mark grouping by category names its own text.
        const { items, unlisted } = renderToSVG(
          { ...drawing.options, width: 640, height: 360 },
          { report: "items" },
        );
        const clicked = new Set<string>();
        for (const [id, info] of Object.entries(drawing.marks)) {
          if (!info.dimensions.includes("category")) continue;
          const listed = !unlisted.some((entry) => entry.markId === id);
          const each = listed
            ? items.filter((item) => item.markId === id && item.rowTable === "data")
            : Array.from({ length: info.table.length }, (_, row) => ({ row, rows: [row] }));
          for (const item of each) {
            const positions = [...item.rows];
            const row = item.row ?? positions[0];
            if (row === undefined) continue;
            // The groupings its rows share, as Herceg's provenance names them.
            const groups = info.dimensions.flatMap((field) => {
              const value = info.table.value(field, row);
              return positions.every((at) => info.table.value(field, at) === value)
                ? [{ field, value }]
                : [];
            });
            const click = itemClick(info.table, { markId: id, row, groups, positions });
            const own = clickedValues(click, { result, drawing }).find(
              (value) => value.column === "category",
            );
            if (own && "value" in own) clicked.add(JSON.stringify(own.value));
          }
        }
        expect([...clicked].sort()).toEqual(ALIKE.map((value) => JSON.stringify(value)).sort());
        // Named: the drawing writes each one's name, on the chart or in an item's tooltip.
        let titled = "";
        try {
          titled = renderToSVG(
            { ...drawing.options, width: 640, height: 360 },
            { tooltip: "title" },
          );
        } catch {
          // Herceg titles only bars, points, lines, areas, heatmaps, pies, and funnels.
        }
        const titles = [...titled.matchAll(/<title>([^<]*)<\/title>/g)].flatMap((match) =>
          (match[1] ?? "").split(/\n|, |: /),
        );
        // A node writes its amount after its name ("null 14").
        const written = tally(
          [...texts(drawing), ...titles].map((text) => text.replace(/ [\d,.]+$/, "")),
        );
        for (const [name, count] of Object.entries(tally(NAMED))) {
          expect([name, written[name] ?? 0], type).toEqual([name, expect.any(Number)]);
          expect(
            written[name] ?? 0,
            `${type} writes ${JSON.stringify(name)}`,
          ).toBeGreaterThanOrEqual(count);
        }
        // Colored: where its series are the groups, the empty group's neutral, and the
        // others each their own, or one measure's one color, never the neutral.
        const series = drawing.series.filter((entry) => !entry.key.includes("total"));
        if (series.length === ALIKE.length) {
          expect(series.map((entry) => entry.label).sort()).toEqual([...NAMED].sort());
          const empty = series.find((entry) => entry.key === EMPTY);
          expect(empty?.color).toBe(emptyColor("light"));
          const named = new Set(series.filter((entry) => entry !== empty).map((e) => e.color));
          expect([1, ALIKE.length - 1]).toContain(named.size);
          expect(named.has(emptyColor("light"))).toBe(false);
        }
      });
    }
  }
});

describe("cells that read alike", () => {
  for (const encoding of ["string", "dict"] as const) {
    it(`each click as itself in a table and a pivot (${encoding})`, async () => {
      const result = alike(encoding);
      const table = (await draw("table", result)).drawing;
      const cells = ALIKE.map((_, row) =>
        clickedValues({ kind: "cell", row, column: "category" }, { result, drawing: table }).find(
          (value) => value.column === "category",
        ),
      );
      expect(cells).toEqual(ALIKE.map((value) => ({ column: "category", value })));
      const { drawing } = await draw("pivot", result);
      if (drawing.kind !== "pivot") throw new Error("not a pivot");
      const options = pivotModelOptions(drawing, toHercegTable(result));
      const model = createPivotGridModel(options);
      const named: unknown[] = [];
      for (let rowIndex = 0; rowIndex < model.rowCount; rowIndex++) {
        if (model.row(rowIndex).kind !== "group") continue;
        const cell = pivotCellClick(options.data, model, { rowIndex, column: "category" });
        if (cell) {
          named.push(
            clickedValues(cell, { result, drawing }).find((value) => value.column === "category"),
          );
        }
      }
      expect(named).toHaveLength(ALIKE.length);
      expect(named).toEqual(
        expect.arrayContaining(ALIKE.map((value) => ({ column: "category", value }))),
      );
    });
  }
});

describe("a missing position", () => {
  const byMonth = () => {
    const result = fixtures.revenueByMonth();
    const times = result.data[0];
    if (Array.isArray(times)) {
      times[3] = null;
      times[7] = null;
    }
    return result;
  };

  it("is not drawn on a time axis, and the drawing says how many", async () => {
    for (const type of ["line", "area", "bar", "trend"]) {
      const { drawing } = await draw(type, byMonth(), type === "trend" ? {} : { y: ["sum_total"] });
      expect(drawing.issues, type).toEqual([
        {
          rows: 2,
          column: "created_at_month",
          reason: "missing",
          message: "2 rows have no Created at: Month and are not shown.",
          source: "{count} rows have no {column} and are not shown.",
        },
      ]);
    }
  });

  it("is said in the chart's description", async () => {
    const drawing = chart((await draw("line", byMonth())).drawing);
    expect(drawing.options.description).toContain(
      "2 rows have no Created at: Month and are not shown.",
    );
  });

  it("is counted on a scatter and on a map", async () => {
    const result = fixtures.customersByCity();
    const latitude = result.columns.findIndex((column) => column.name === "latitude");
    const data = result.data[latitude];
    if (Array.isArray(data)) data[0] = null;
    const { drawing } = await draw("map", result);
    expect(drawing.issues?.map((issue) => issue.message)).toEqual([
      "1 row has no Latitude and is not shown.",
    ]);
  });
});

describe("a missing measure", () => {
  it("is a gap in a line, not zero, and no row is left out", async () => {
    const result = fixtures.revenueByMonth();
    const index = result.columns.findIndex((column) => column.name === "sum_total");
    const data = result.data[index];
    if (Array.isArray(data)) data[4] = null;
    const drawing = chart((await draw("line", result, { y: ["sum_total"] })).drawing);
    expect(drawing.issues).toEqual([]);
    expect(Number.isNaN(mark(drawing, "line").table.numbers("sum_total")[4])).toBe(true);
  });

  it("is a bar's empty place: its band is kept", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, TOTAL],
      [
        ["Kitchen", 100],
        ["Books", null],
      ],
    );
    const drawing = chart((await draw("bar", result)).drawing);
    expect(drawing.issues).toEqual([]);
    expect(texts(drawing)).toContain("Books");
  });

  it("is left out of a pie's total, and the pie says so", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, TOTAL],
      [
        ["Kitchen", 100],
        ["Books", null],
        ["Toys", -20],
        ["Garden", 50],
      ],
    );
    const drawing = chart((await draw("pie", result)).drawing);
    expect(drawing.issues?.map((issue) => issue.message)).toEqual([
      "1 row has no Total and is not shown.",
      "1 row has a negative Total and is not shown.",
    ]);
    expect(texts(drawing)).toContain("150");
  });

  it("stacks bars signed where shares of a whole would need values of zero or more", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "status", displayName: "Status", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Paid", 10],
        ["Kitchen", "Refunded", -5],
        ["Books", "Paid", 30],
      ],
    );
    const drawn = await draw("bar", result, { series: "status", stack: "normalized" });
    expect(drawn.issues.map((issue) => issue.key)).toContain("stack");
    expect(drawn.settings).toMatchObject({ stack: "stacked" });
    expect(() => render(drawn.drawing, result)).not.toThrow();
  });

  it("is an empty cell of a pivot, not zero", async () => {
    const result = fixtures.makeResult(
      [
        CATEGORY,
        { name: "status", displayName: "Status", baseType: "string" },
        { ...TOTAL, additive: false },
      ],
      [
        ["Kitchen", "Paid", 10],
        ["Kitchen", "Refunded", null],
        ["Books", "Paid", 30],
        ["Books", "Refunded", 5],
      ],
    );
    const { drawing } = await draw("pivot", result);
    expect(drawing.issues).toEqual([]);
    const kitchen = render(drawing, result)
      .split("\n")
      .find((line) => line.startsWith("Kitchen"));
    expect(kitchen?.split(" | ").map((cell) => cell.trim())).toEqual(["Kitchen", "10", ""]);
  });

  it("reads nothing in a pivot whose totals are shown, in its cell and in a total of no values", async () => {
    const result = fixtures.makeResult(
      [CATEGORY, { name: "status", displayName: "Status", baseType: "string" }, TOTAL],
      [
        ["Kitchen", "Paid", 10],
        ["Kitchen", "Refunded", null],
        ["Books", "Paid", 30],
      ],
    );
    const { drawing } = await draw("pivot", result, { totals: true });
    expect(drawing.issues).toEqual([]);
    const lines = render(drawing, result)
      .split("\n")
      .map((line) => line.split(" | ").map((cell) => cell.trim()));
    expect(lines).toEqual([
      ["Category", "Paid", "Refunded", "Total"],
      ["Kitchen", "10", "", "10"],
      ["Books", "30", "", "30"],
      ["Total", "40", "", "40"],
    ]);
  });
});
