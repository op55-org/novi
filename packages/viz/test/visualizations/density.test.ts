import type { ClickedValue, ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  columnPickers,
  noticeTexts,
  offeredColumns,
  resultStats,
  type StoredSettings,
} from "../../src/index.ts";
import { cellsFor, cutOf, roundWidth } from "../../src/visualizations/density/cells.ts";
import { density } from "../../src/visualizations/density/definition.ts";
import { levelsOf } from "../../src/visualizations/density/field.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { handed } from "../handed.ts";
import { draw, itemClick, registry, render, staticContext } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(density, {
  fits: () => fixtures.rawOrders(300),
  misfits: { result: fixtures.revenueByCategory, reason: /two numbers/ },
  stored: { x: "total", y: "discount", shape: "contours", colorScale: "log", cells: 12 },
  resolvesTo: { x: "total", y: "discount", shape: "contours", colorScale: "log", cells: 12 },
  gone: { x: GONE },
});

type Amount = number | null;

/** Rows of a whole number, an amount, and a weight. */
const pairs = (rows: readonly (readonly [Amount, Amount, Amount?])[]): ResultSet =>
  fixtures.makeResult(
    [
      {
        name: "items",
        displayName: "Items",
        baseType: "integer",
        kind: "raw",
        role: "measure",
      },
      { name: "price", displayName: "Price", baseType: "float", kind: "raw", role: "measure" },
      { name: "sales", displayName: "Sales", baseType: "float", kind: "raw", role: "measure" },
    ],
    rows.map(([items, price, sales = 1]) => [items, price, sales]),
  );

async function chart(result: ResultSet, settings: StoredSettings = {}) {
  const drawn = await draw("density", result, settings);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  return { drawn, drawing: drawn.drawing };
}

/** Each cell drawn, by what its tooltip says of it. */
function said(drawing: ChartDrawing): string[] {
  return (reported(drawing, { width: 640, height: 360 }).titles ?? []).map((title) =>
    title.replaceAll("\n", " | "),
  );
}

/** The click a cell gives, by its place among the cells drawn. */
function clicked(drawing: ChartDrawing, result: ResultSet, row: number) {
  const info = drawing.marks.cells;
  if (info === undefined) throw new Error("no cells");
  return clickedValues(
    itemClick(info.table, { markId: "cells", groups: [], row, positions: [row] }),
    { result, drawing },
  );
}

describe("cells cut from rows", () => {
  it("say their ranges and how many rows they hold", async () => {
    // Prices from 1 to 9 in cells of 2: 5 up, the nearest round width to 8 over 5.
    const result = pairs([
      [1, 1],
      [1, 1.5],
      [2, 3],
      [3, 9],
      [3, 8.5],
      [3, 8],
    ]);
    const { drawing } = await chart(result, { x: "items", y: "price" });
    expect(said(drawing).sort()).toEqual([
      "Items: 1 | Price: 0 – 2 | Rows: 2",
      "Items: 2 | Price: 2 – 4 | Rows: 1",
      "Items: 3 | Price: 8 – 10 | Rows: 3",
    ]);
  });

  it("say edges their format writes alike as they are, under the pointer and in the description", async () => {
    const bins = (name: string, width: number, semanticType?: "currency") => ({
      name,
      displayName: name.toUpperCase(),
      baseType: "decimal" as const,
      binning: { width, origin: 0 },
      ...(semanticType ? { semanticType } : {}),
    });
    const result = fixtures.makeResult(
      [
        bins("x", 0.001, "currency"),
        bins("y", 1),
        { name: "n", baseType: "decimal", kind: "aggregation", additive: true },
      ],
      [
        [0, 0, 3],
        [0.001, 0, 2],
        // Written apart, these are written in the format.
        [0.004, 0, 2.5],
      ],
    );
    const { drawing } = await chart(result);
    expect(said(drawing).map((text) => text.split(" | ")[0])).toEqual([
      "X: 0 – 0.001",
      "X: 0.001 – 0.002",
      "X: 0.00 – 0.01",
    ]);
    const { description } = readDrawing(render(drawing, result));
    expect(description).toContain("lowest 2 at X 0.001 – 0.002, Y 0 – 1");
    expect(description).toContain("highest 3 at X 0 – 0.001, Y 0 – 1");
    // Whatever else the column's display makes of an edge.
    const mapped = await chart(result, {
      columns: { x: { display: { mappings: [{ value: 0, text: "None" }] } } },
    });
    expect(said(mapped.drawing)[0]).toContain("X: 0 – 0.001");
    expect(readDrawing(render(mapped.drawing, result)).description).toContain("X 0 – 0.001");
  });

  it("add up a measure in decimals where one is chosen", async () => {
    const result = pairs([
      [1, 1, 0.1],
      [1, 1.5, 0.2],
      [3, 9, 5],
    ]);
    const { drawing } = await chart(result, { x: "items", y: "price", value: "sales" });
    expect(said(drawing).sort()).toEqual([
      "Items: 1 | Price: 0 – 2 | Sales: 0.3",
      "Items: 3 | Price: 8 – 10 | Sales: 5",
    ]);
  });

  it("hold the greatest value in the last of them where it lies on their edge, and a click there its end", async () => {
    const result = pairs([
      [1, 0],
      [2, 5],
      [3, 10],
      [3, 9.5],
    ]);
    const { drawing } = await chart(result, { x: "items", y: "price" });
    const at = said(drawing).findIndex((text) => text.startsWith("Items: 3"));
    expect(said(drawing)[at]).toBe("Items: 3 | Price: 8 – 10 | Rows: 2");
    expect(clicked(drawing, result, at)).toEqual([
      { column: "items", value: 3 },
      { column: "price", from: 8, to: 10, closed: true },
    ]);
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "items", value: 1 },
      { column: "price", from: 0, to: 2 },
    ]);
  });

  it("are the same at any size drawn", async () => {
    const result = fixtures.rawOrders(500);
    const at = async (width: number, height: number) => {
      const drawn = await draw(
        "density",
        result,
        { x: "total", y: "discount" },
        { ...staticContext(), width, height },
      );
      if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
      return drawn.drawing.marks.cells?.members;
    };
    expect(await at(240, 160)).toEqual(await at(1600, 900));
  });

  it("leave out rows with no number or an amount below zero, and say so", async () => {
    const result = pairs([
      [1, 1, 1],
      [null, 2, 1],
      [2, null, 1],
      [2, 3, -4],
      [3, Number.POSITIVE_INFINITY, 1],
      [3, 4, 0],
    ]);
    const { drawn } = await chart(result, { x: "items", y: "price", value: "sales" });
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has no Items and is not shown.",
      "1 row has no Price and is not shown.",
      "1 row has a negative Sales and is not shown.",
      "1 row has an infinite Price and is not shown.",
    ]);
  });

  it("are drawn of one value, and of none", async () => {
    const one = await chart(
      pairs([
        [4, 2.5],
        [4, 2.5],
        [4, 2.5],
      ]),
      { x: "items", y: "price" },
    );
    expect(said(one.drawing)).toEqual(["Items: 4 | Price: 2.4 – 2.6 | Rows: 3"]);
    const none = await chart(
      pairs([
        [null, 1],
        [null, 2],
        [null, 3],
      ]),
      { x: "items", y: "price" },
    );
    expect(said(none.drawing)).toEqual([]);
  });
});

describe("a cut", () => {
  const PRICE = { name: "p", displayName: "P", baseType: "float", kind: "raw" } as const;
  const cut = (values: number[], count: number, baseType: "float" | "integer" = "float") => {
    const kept = new Uint8Array(values.length).fill(1);
    return cutOf(
      { ...PRICE, role: "measure", baseType },
      (row) => values[row] ?? 0,
      values,
      { kept, placed: kept },
      { about: count, most: count },
    );
  };

  it("is as many cells as the rows ask, 8 to 40", () => {
    expect([1, 100, 1000, 2000, 8000, 1e6].map(cellsFor)).toEqual([8, 9, 20, 25, 40, 40]);
  });

  it("has widths of 1, 2, or 5 times a power of ten, the nearest in proportion", () => {
    expect([1, 1.4, 1.5, 3, 3.3, 7, 7.2, 0.0013, 4321].map(roundWidth)).toEqual([
      1, 1, 2, 2, 5, 5, 10, 0.001, 5000,
    ]);
  });

  it("puts every value in one cell, between edges that are multiples of its width", () => {
    const next = fixtures.random(3);
    for (const scale of [1e-6, 0.1, 1, 37, 1e9]) {
      const values = Array.from({ length: 200 }, () => (next() - 0.4) * scale);
      const own = cut(values, 17);
      values.forEach((value, row) => {
        const { from, to, low, high, closed } = own.spans[row] ?? {};
        expect([Number(from), Number(to)]).toEqual([low, high]);
        const inside = value < Number(to) || (closed === true && value === own.high);
        expect(value >= Number(from) && inside).toBe(true);
        const edge = Number(from) / own.width;
        expect(Math.abs(edge - Math.round(edge))).toBeLessThan(1e-6);
        expect(low).toBeGreaterThanOrEqual(own.low);
        expect(high).toBeLessThanOrEqual(own.high);
      });
    }
  });

  it("gives whole numbers cells no narrower than one, the last its own", () => {
    const own = cut([1, 2, 3, 4, 5], 30, "integer");
    expect(own).toMatchObject({ width: 1, low: 1, high: 6 });
    expect(own.spans.map((span) => [span?.from, span?.closed])).toEqual(
      ["1", "2", "3", "4", "5"].map((from) => [from, false]),
    );
  });

  it("is never finer than the doubles there can tell apart", () => {
    const own = cut([1e9, 1e9 + 2 ** -22], 20);
    expect(own.spans.every((span) => span && span.low < span.high)).toBe(true);
    expect(new Set(own.spans).size).toBeLessThanOrEqual(2);
    expect(own.width).toBeGreaterThan(1e9 / 2 ** 50);
  });
});

describe("whole numbers past what a double holds", () => {
  /** Rows of an exact whole number and an amount, the number given as its digits. */
  const large = (
    rows: readonly (readonly [string | null, number | null])[],
    binning?: { width: number; origin: number },
  ): ResultSet =>
    fixtures.makeResult(
      [
        {
          name: "large",
          displayName: "Large",
          baseType: "integer",
          encoding: "string",
          ...(binning === undefined
            ? { kind: "raw", role: "measure" }
            : { kind: "breakout", role: "dimension", binning }),
        },
        {
          name: "price",
          displayName: "Price",
          baseType: "float",
          ...(binning === undefined
            ? { kind: "raw", role: "measure" }
            : { kind: "breakout", role: "dimension", binning: { width: 2, origin: 0 } }),
        },
        ...(binning === undefined
          ? []
          : [
              {
                name: "count",
                displayName: "Count",
                baseType: "integer",
                kind: "aggregation",
                additive: true,
              } as const,
            ]),
      ],
      rows.map((row) => (binning === undefined ? [...row] : [...row, 1])),
    );

  /** Whether digits lie from one edge up to the other, and at it where the cell is closed. */
  const between = (digits: string, clicked: ClickedValue): boolean => {
    if ("value" in clicked) return String(clicked.value) === digits;
    if (!("from" in clicked)) return false;
    const [value, from, to] = [digits, clicked.from, clicked.to].map((one) => BigInt(one));
    if (value === undefined || from === undefined || to === undefined) return false;
    return value >= from && (value < to || (clicked.closed === true && value === to));
  };

  it("lie in the cell that says so, whose click holds them and no others", async () => {
    const texts = ["980", "999", "1050", "1040", "995"].map((end) =>
      (9007199254740000n + BigInt(end)).toString(),
    );
    const result = large(texts.map((text, row) => [text, row < 2 ? 1 : 4]));
    const { drawn, drawing } = await chart(result, { x: "large", y: "price" });
    expect(noticeTexts(drawn.notices)).toEqual([]);
    const members = drawing.marks.cells?.members ?? [];
    expect(members.flat().sort()).toEqual([0, 1, 2, 3, 4]);
    const spans = members.map((_, cell) => clicked(drawing, result, cell)[0] as ClickedValue);
    texts.forEach((text, row) => {
      const holding = spans.flatMap((span, cell) => (between(text, span) ? [cell] : []));
      const own = members.findIndex((rows) => rows.includes(row));
      expect(holding, text).toContain(own);
      // Another cell that holds it stands elsewhere up the chart.
      const span = JSON.stringify(spans[own]);
      expect(new Set(holding.map((cell) => JSON.stringify(spans[cell])))).toEqual(new Set([span]));
    });
    expect(said(drawing)).toContain(
      "Large: 9,007,199,254,740,990 – 9,007,199,254,741,000 | Price: 1 – 1.5 | Rows: 1",
    );
  });

  it("are each drawn where the query put them in bins of one", async () => {
    const texts = ["9007199254740980", "9007199254740993", "9007199254740994", "9007199254741050"];
    const result = large(
      texts.map((text, row) => [text, row * 2]),
      { width: 1, origin: 0 },
    );
    const { drawn, drawing } = await chart(result);
    expect(noticeTexts(drawn.notices)).toEqual([]);
    expect(said(drawing)).toEqual([
      "Large: 9,007,199,254,740,980 | Price: 0 – 2 | Count: 1",
      "Large: 9,007,199,254,740,993 | Price: 2 – 4 | Count: 1",
      "Large: 9,007,199,254,740,994 | Price: 4 – 6 | Count: 1",
      "Large: 9,007,199,254,741,050 | Price: 6 – 8 | Count: 1",
    ]);
    expect(clicked(drawing, result, 1)[0]).toEqual({
      column: "large",
      from: "9007199254740993",
      to: 9007199254740994,
    });
  });

  it("leave small ones in the same column in cells of their own", async () => {
    const result = large([
      ["1", 0],
      ["2", 0],
      ["3", 0],
      ["4", 0],
      ["9007199254740993", null],
    ]);
    const { drawn, drawing } = await chart(result, { x: "large", y: "price" });
    expect(said(drawing)).toEqual(
      ["1", "2", "3", "4"].map((one) => `Large: ${one} | Price: 0 – 1 | Rows: 1`),
    );
    expect(noticeTexts(drawn.notices)).toEqual(["1 row has no Price and is not shown."]);
  });

  it("are said to be too large where no double is near them, never missing", async () => {
    const result = large([
      ["1", 0],
      ["2", 1],
      ["3", 2],
      [`1${"0".repeat(309)}`, 3],
    ]);
    const { drawn } = await chart(result, { x: "large", y: "price" });
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has a Large too large to draw and is not shown.",
    ]);
  });
});

describe("the largest numbers a double holds", () => {
  it("are said to be too large to draw, and squeeze no other into one cell", async () => {
    const result = pairs([
      [1, 0],
      [2, 1],
      [3, 2],
      [4, Number.MAX_VALUE],
    ]);
    const { drawn, drawing } = await chart(result, { x: "items", y: "price" });
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has a Price too large to draw and is not shown.",
    ]);
    expect(drawing.marks.cells?.members).toEqual([[0], [1], [2]]);
  });
});

describe("cells of bins the query made", () => {
  const result = fixtures.ordersByTotalAndDiscountBins();

  it("are the query's own, colored by its count, and clicked as its bins", async () => {
    const { drawing } = await chart(result);
    const cells = said(drawing);
    expect(cells).toHaveLength(result.rowCount);
    expect(cells[0]).toBe(
      `Total: $20 bins: 0.00 – 20.00 | Discount: $4 bins: 0.00 – 4.00 | Count: ${(result.data[2] as number[])[0]}`,
    );
    // The description names a cell by its edges, both as their field writes its numbers.
    expect(reported(drawing, { width: 640, height: 360 }).svg).toContain(
      "highest 864 at Total: $20 bins 20.00 – 40.00, Discount: $4 bins 0.00 – 4.00",
    );
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "total_bins", from: 0, to: 20 },
      { column: "discount_bins", from: 0, to: 4 },
      { column: "count", value: (result.data[2] as number[])[0] },
    ]);
  });

  it("are drawn automatically, for any number of rows behind them", () => {
    expect(registry.automatic(result.columns, resultStats(result))).toBe("density");
  });
});

/** Two numbers in bins of two, with more columns and their rows. */
const inBins = (
  columns: readonly fixtures.ColumnSpec[],
  rows: readonly (readonly (string | number | null)[])[],
  binning = { width: 2, origin: 0 },
): ResultSet =>
  fixtures.makeResult(
    [
      { name: "x", displayName: "X", baseType: "float", binning },
      { name: "y", displayName: "Y", baseType: "float", binning },
      ...columns,
    ],
    rows,
  );

const COUNT: fixtures.ColumnSpec = {
  name: "count",
  displayName: "Count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
};
const TEAM: fixtures.ColumnSpec = { name: "team", displayName: "Team", baseType: "string" };

describe("what an axis takes", () => {
  const automatic = (result: ResultSet) => registry.automatic(result.columns, resultStats(result));
  const fits = (result: ResultSet) => density.suitability(result.columns, resultStats(result)).fits;

  it("is a number the query put in bins where it summarized, never what it worked out", async () => {
    const result = inBins(
      [COUNT],
      [
        [0, 0, 2],
        [0, 4, 1],
        [2, 4, 1],
      ],
    );
    await expect(draw("density", result, { x: "x", y: "count" })).rejects.toThrow(
      "Y axis: Count can no longer be used there.",
    );
    const chosen = await draw("density", result);
    expect(chosen.settings).toMatchObject({ x: "x", y: "y", value: "count" });
    const picker = columnPickers((await registry.load("density")).panel).find(
      ({ key }) => key === "y",
    );
    if (picker === undefined) throw new Error("no picker");
    const offered = offeredColumns(picker, {
      panel: (await registry.load("density")).panel,
      columns: result.columns,
      stats: resultStats(result),
      stored: {},
      resolved: (key) => (chosen.settings as Record<string, unknown>)[key],
    });
    expect(offered.map(({ name }) => name)).toEqual(["x", "y"]);
  });

  it("is no key, so a key in bins beside one other number is no density", () => {
    const [x, y, count] = inBins([COUNT], []).columns;
    if (!x || !y || !count) throw new Error("no columns");
    const result = {
      ...inBins(
        [COUNT],
        [
          [0, 0, 1],
          [2, 0, 1],
          [2, 4, 1],
          [4, 4, 1],
        ],
      ),
      columns: [{ ...x, semanticType: "key" }, y, count],
    } as ResultSet;
    expect(fits(result)).toBe(false);
    expect(automatic(result)).not.toBe("density");
  });

  it("leaves bins so far apart that none could be seen to the table", () => {
    const result = (step: number) =>
      inBins(
        [COUNT],
        [
          [0, 0, 1],
          [step, 1, 9],
          [2 * step, 2, 3],
        ],
        { width: 1, origin: 0 },
      );
    expect(automatic(result(5000))).toBe("table");
    expect(automatic(result(20))).toBe("density");
  });
});

describe("bins too many to see each", () => {
  it("are drawn several to a cell, each whole, and said one by one by its click", async () => {
    const result = inBins(
      [COUNT],
      [
        [0, 0, 1],
        [10_000, 1, 9],
        [5000, 2, 3],
        [5001, 2, 4],
      ],
      { width: 1, origin: 0 },
    );
    const { drawing } = await chart(result);
    expect(said(drawing)).toEqual([
      "X: 0 – 2,000 | Y: 0 – 1 | Count: 1",
      "X: 10,000 – 12,000 | Y: 1 – 2 | Count: 9",
      "X: 4,000 – 6,000 | Y: 2 – 3 | Count: 7",
    ]);
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "x", from: 0, to: 1 },
      { column: "y", from: 0, to: 1 },
      { column: "count", value: 1 },
    ]);
    const y = { column: "y", from: 2, to: 3 };
    expect(clicked(drawing, result, 2)).toEqual([
      y,
      {
        column: "count",
        of: [
          [{ column: "x", from: 5000, to: 5001 }, y],
          [{ column: "x", from: 5001, to: 5002 }, y],
        ],
        whole: true,
      },
    ]);
    // Of rows alone there is no number to say the bins by, and the cell is more than one of them.
    const rows = await chart(result, { value: null });
    expect(clicked(rows.drawing, result, 2)).toEqual([]);
  });

  it("are in the cell their middle is in, whichever side of an edge a start is rounded to", async () => {
    const binning = { width: 0.07, origin: 0.03 };
    const rows = Array.from({ length: 301 }, (_, at) => [at * 0.07 + 0.03, 0.03, 1]);
    const { drawing } = await chart(inBins([COUNT], rows, binning));
    const texts = said(drawing);
    expect(texts).toHaveLength(7);
    expect(texts.map((text) => text.split(" | ").at(-1))).toEqual([
      ...Array.from({ length: 6 }, () => "Count: 50"),
      "Count: 1",
    ]);
  });
});

describe("a cell's click", () => {
  it("carries the measure of the one summary row it is, whose condition says its rows", async () => {
    const result = inBins(
      [COUNT],
      [
        [0, 0, 1],
        [0, 4, 3],
      ],
    );
    for (const shape of ["squares", "contours"]) {
      const { drawing } = await chart(result, { shape });
      expect(clicked(drawing, result, 1)).toEqual([
        { column: "x", from: 0, to: 2 },
        { column: "y", from: 4, to: 6 },
        { column: "count", value: 3 },
      ]);
    }
  });

  it("says the groups of several summary rows, which no axis shows", async () => {
    const result = inBins(
      [TEAM, COUNT],
      [
        [0, 0, "A", 1],
        [0, 0, "B", 2],
        [0, 4, "A", 3],
      ],
    );
    const { drawing } = await chart(result);
    expect(said(drawing)).toEqual([
      "X: 0 – 2 | Y: 0 – 2 | Count: 3",
      "X: 0 – 2 | Y: 4 – 6 | Count: 3",
    ]);
    const cell = [
      { column: "x", from: 0, to: 2 },
      { column: "y", from: 0, to: 2 },
    ];
    expect(clicked(drawing, result, 0)).toEqual([
      ...cell,
      {
        column: "count",
        of: ["A", "B"].map((team) => [...cell, { column: "team", value: team }]),
        whole: true,
      },
    ]);
    expect(clicked(drawing, result, 1)).toEqual([
      { column: "x", from: 0, to: 2 },
      { column: "y", from: 4, to: 6 },
      { column: "team", value: "A" },
      { column: "count", value: 3 },
    ]);
  });

  it("holds only rows it adds up, where others lie between its edges without an amount", async () => {
    const result = pairs([
      [1, 0, 2],
      [1, 0, 5],
      [1, 0, null],
      [1, 0, -4],
      [2, 9, 1],
    ]);
    const { drawing } = await chart(result, { x: "items", y: "price", value: "sales" });
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "items", value: 1 },
      { column: "price", from: 0, to: 2 },
      { column: "sales", from: 2, to: 5, closed: true },
    ]);
    expect(clicked(drawing, result, 1)).toEqual([
      { column: "items", value: 2 },
      { column: "price", from: 8, to: 10 },
    ]);
  });
});

describe("contours", () => {
  /** The surface a drawing's contours are of: each place, and its value. */
  function surface(drawing: ChartDrawing) {
    const mark = drawing.options.marks.map(handed).find((one) => one?.spec.id === "contours");
    if (mark === undefined) throw new Error("no contours");
    const read = (channel: string) => mark.table.numbers(String(mark.spec[channel]));
    return { x: read("x"), y: read("y"), value: read("color"), spec: mark.spec };
  }

  it("are of each cell's rows spread by a normal curve a cell wide, folded back at the edges", async () => {
    const result = fixtures.rawOrders(400);
    const { drawing } = await chart(result, { x: "total", y: "discount", shape: "contours" });
    const info = drawing.marks.cells;
    if (info?.members === undefined) throw new Error("no cells");
    const field = (name: string) => info.table.numbers(name);
    const [x1, y1] = [field("total"), field("discount")];
    // Each cell, worked out apart: its middle, and how many rows it holds.
    const width = Math.min(...steps(x1));
    const height = Math.min(...steps(y1));
    const ends = (starts: ArrayLike<number>, step: number) => {
      const all = Array.from(starts);
      return [Math.min(...all), Math.max(...all) + step] as const;
    };
    const [lowX, highX] = ends(x1, width);
    const [lowY, highY] = ends(y1, height);
    const curve = (distance: number, spread: number) =>
      Math.exp(-0.5 * (distance / spread) ** 2) / Math.sqrt(2 * Math.PI);
    const folded = (at: number, middle: number, low: number, high: number, spread: number) =>
      curve(at - middle, spread) +
      curve(at - (2 * low - middle), spread) +
      curve(at - (2 * high - middle), spread);
    const drawn = surface(drawing);
    let most = 0;
    let apart = 0;
    for (let at = 0; at < drawn.value.length; at++) {
      let expected = 0;
      for (let cell = 0; cell < info.table.length; cell++) {
        expected +=
          (info.members[cell]?.length ?? 0) *
          folded(drawn.x[at] ?? 0, (x1[cell] ?? 0) + width / 2, lowX, highX, width) *
          folded(drawn.y[at] ?? 0, (y1[cell] ?? 0) + height / 2, lowY, highY, height);
      }
      most = Math.max(most, expected);
      apart = Math.max(apart, Math.abs(expected - (drawn.value[at] ?? 0)));
    }
    expect(apart).toBeLessThan(0.005 * most);
    expect(heldUnder(drawn, (highX - lowX) / width, (highY - lowY) / height)).toBeCloseTo(400, 6);
  });

  /** How many rows lie under a surface over so many cells across and up: its volume. */
  function heldUnder(
    { x, y, value }: { x: ArrayLike<number>; y: ArrayLike<number>; value: ArrayLike<number> },
    cellsAcross: number,
    cellsHigh: number,
  ): number {
    const along = new Set(Array.from(x)).size;
    const up = new Set(Array.from(y)).size;
    let held = 0;
    for (let at = 0; at < value.length; at++) {
      const column = at % along;
      const row = Math.floor(at / along);
      // Places at the edges stand for half a step each way.
      const part = (column % (along - 1) === 0 ? 0.5 : 1) * (row % (up - 1) === 0 ? 0.5 : 1);
      held += (value[at] ?? 0) * part;
    }
    return held * (cellsAcross / (along - 1)) * (cellsHigh / (up - 1));
  }

  it.each([
    ["one cell", Array.from({ length: 3 }, () => [4, 2.5] as const)],
    ["a strip a cell wide", Array.from({ length: 9 }, (_, at) => [4, at] as const)],
    [
      "a corner, with another far off",
      [...Array.from({ length: 20 }, () => [1, 0] as const), [9, 40] as const],
    ],
  ])("hold every row of %s", async (_, rows) => {
    const result = pairs(rows);
    const { drawing } = await chart(result, { x: "items", y: "price", shape: "contours" });
    const drawn = surface(drawing);
    const reach = (values: ArrayLike<number>) =>
      Math.max(...Array.from(values)) - Math.min(...Array.from(values));
    // The whole numbers' cells are one wide; the prices' are as a click on one says.
    const [, price] = clicked(drawing, result, 0);
    if (price === undefined || !("from" in price)) throw new Error("no range of prices");
    const high = Number(price.to) - Number(price.from);
    expect(heldUnder(drawn, reach(drawn.x), reach(drawn.y) / high)).toBeCloseTo(rows.length, 6);
  });

  it("stand over every cell, which are what is pointed at and clicked", async () => {
    const result = fixtures.rawOrders(400);
    const squares = await chart(result, { x: "total", y: "discount" });
    const contours = await chart(result, { x: "total", y: "discount", shape: "contours" });
    expect(contours.drawing.marks.cells?.members).toEqual(squares.drawing.marks.cells?.members);
    expect(surface(contours.drawing).spec).toMatchObject({ pick: false, inspect: false });
    expect(said(contours.drawing)).toEqual(said(squares.drawing));
    expect(clicked(contours.drawing, result, 0)).toEqual(clicked(squares.drawing, result, 0));
  });

  it("are drawn at round levels that reach the surface's highest place", () => {
    expect(levelsOf(37, "linear")).toEqual([5, 10, 15, 20, 25, 30, 35, 40]);
    expect(levelsOf(0.9, "linear")).toEqual([0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(levelsOf(37, "log")).toEqual([0.5, 1, 2, 5, 10, 20, 50]);
    expect(levelsOf(1, "log")).toEqual([0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1]);
    for (const most of [1e-7, 0.33, 6, 99, 1234, 5e12]) {
      for (const scale of ["linear", "log"] as const) {
        const levels = levelsOf(most, scale);
        expect(levels.at(-1)).toBeGreaterThanOrEqual(most);
        expect(levels.length).toBeGreaterThanOrEqual(2);
        expect(levels.length).toBeLessThanOrEqual(12);
        expect([...levels].sort((a, b) => a - b)).toEqual(levels);
      }
    }
  });
});

/** The distances between neighbouring distinct values. */
function steps(values: ArrayLike<number>): number[] {
  const sorted = [...new Set(Array.from(values))].sort((a, b) => a - b);
  return sorted.slice(1).map((value, at) => value - (sorted[at] ?? 0));
}

describe("hexagons", () => {
  /** The rows of each hexagon Herceg drew, and what its tooltip says. */
  const drawnIn = (drawing: ChartDrawing) => {
    const { listed, titles = [] } = reported(drawing, { width: 640, height: 360 });
    return { rows: (listed?.items ?? []).map((item) => [...item.rows]), titles };
  };

  it("hold every row once, and name none of them when clicked", async () => {
    const result = fixtures.rawOrders(600);
    const { drawing } = await chart(result, { x: "total", y: "discount", shape: "hexagons" });
    const rows = drawnIn(drawing).rows.flat();
    expect(rows.sort((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, row) => row));
    expect(clicked(drawing, result, 0)).toEqual([]);
  });

  it("add up their rows' amounts to the last digit, and say so where Herceg writes them rounded", async () => {
    const amounts = ["9007199254740993", "2", "9007199254740993", "0.25"];
    const result = fixtures.makeResult(
      [
        { name: "x", displayName: "X", baseType: "float", kind: "raw", role: "measure" },
        { name: "y", displayName: "Y", baseType: "float", kind: "raw", role: "measure" },
        {
          name: "sales",
          displayName: "Sales",
          baseType: "decimal",
          kind: "raw",
          role: "measure",
          encoding: "string",
        },
      ],
      amounts.map((amount, row) => [row < 2 ? 0 : 8, row < 2 ? 0 : 4, amount]),
    );
    const { drawn, drawing } = await chart(result, {
      shape: "hexagons",
      x: "x",
      y: "y",
      value: "sales",
    });
    const { rows, titles } = drawnIn(drawing);
    expect(rows).toEqual([
      [0, 1],
      [2, 3],
    ]);
    // The doubles nearest the sums, not the sum of the doubles nearest the amounts.
    expect(titles[0]).toMatch(/9,007,199,254,740,996 from 2 rows$/);
    expect(titles[1]).toMatch(/9,007,199,254,740,994 from 2 rows$/);
    expect(noticeTexts(drawn.notices)).toEqual([
      "Some Sales labels and totals are approximate. From the original values: X 0, Y 0: 9,007,199,254,740,995, X 8, Y 4: 9,007,199,254,740,993.25.",
    ]);
  });

  it.each([
    ["spread", (next: () => number) => [next() * 100, next() * 7]],
    [
      "on whole numbers, which lie between hexagons",
      (next: () => number) => [Math.floor(next() * 40), Math.floor(next() * 12)],
    ],
    ["in one line", (next: () => number) => [3, next()]],
    ["at one place", () => [3, 0]],
    [
      "of large numbers near one another",
      (next: () => number) => [
        9007199254740900 + Math.floor(next() * 40) * 2,
        Math.floor(next() * 9),
      ],
    ],
  ] as const)("hold the rows Herceg puts in them, %s", async (_, make) => {
    const next = fixtures.random(11);
    const result = pairs(
      Array.from({ length: 400 }, () => {
        const [items = 0, price = 0] = make(next);
        return [items, price, Math.floor(next() * 50)];
      }),
    );
    const settings = { x: "items", y: "price", value: "sales", shape: "hexagons" };
    const { drawing } = await chart(result, settings);
    const sales = result.data[2] as number[];
    const { rows, titles } = drawnIn(drawing);
    expect(rows.flat()).toHaveLength(400);
    // Added up apart, from the rows Herceg says each holds.
    const sums = rows.map((held) => held.reduce((sum, row) => sum + (sales[row] ?? 0), 0));
    const told = titles.map((title) =>
      Number(/([\d,.]+) from/.exec(title)?.[1]?.replace(/,/g, "")),
    );
    expect(told.sort((a, b) => a - b)).toEqual(sums.sort((a, b) => a - b));
  });

  it("say in the panel that a click on one opens nothing", async () => {
    const result = fixtures.rawOrders(100);
    const settings = { x: "total", y: "discount" };
    const help = async (shape: string, truncated = false) =>
      (await chart({ ...result, truncated }, { ...settings, shape })).drawing.settingHelp?.shape;
    expect(await help("squares")).toBeUndefined();
    expect(await help("hexagons")).toBe("A click on a hexagon opens nothing.");
    expect(await help("squares", true)).toMatch(/count rows by bins of both numbers/);
  });
});

describe("the key of a density's colors", () => {
  it("is in a line above the drawing, beside a low one, and gone where it would leave the cells less than half", async () => {
    const result = fixtures.ordersByTotalAndDiscountBins();
    const keyed = async (width: number, height: number, shape = "squares") => {
      const drawn = await draw("density", result, { shape }, { ...staticContext(), width, height });
      if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
      const { options } = drawn.drawing;
      if (options.legend === false) return "none";
      const [bar] = (options.guides ?? []) as unknown as { place?: { side?: string } }[];
      return bar?.place?.side ?? "legend";
    };
    expect(await keyed(640, 360)).toBe("legend");
    expect(await keyed(200, 160)).toBe("top");
    expect(await keyed(166, 62)).toBe("right");
    // The smallest card of a dashboard, on a desktop and on a tablet.
    expect(await keyed(125, 62)).toBe("none");
    expect(await keyed(92, 62)).toBe("none");
    expect(await keyed(92, 62, "contours")).toBe("none");
  });
});

describe("a density's fit", () => {
  const score = (result: ResultSet, id = "density") => {
    const suitability = registry.get(id)?.suitability(result.columns, resultStats(result));
    return suitability?.fits ? suitability.score : 0;
  };

  it("is over a scatter's only for more rows than points can show, and never automatic for rows", () => {
    expect(score(fixtures.rawOrders(400))).toBeLessThan(score(fixtures.rawOrders(400), "scatter"));
    expect(score(fixtures.rawOrders(2000))).toBeLessThan(
      score(fixtures.rawOrders(2000), "scatter"),
    );
    const many = fixtures.rawOrders(2001);
    expect(score(many)).toBeGreaterThan(score(many, "scatter"));
    expect(registry.automatic(many.columns, resultStats(many))).toBe("table");
  });

  it("leaves places grouped into bins to the map", () => {
    const places = fixtures.makeResult(
      [
        {
          name: "latitude",
          displayName: "Latitude",
          baseType: "float",
          semanticType: "latitude",
          binning: { width: 1, origin: 0 },
        },
        {
          name: "longitude",
          displayName: "Longitude",
          baseType: "float",
          semanticType: "longitude",
          binning: { width: 1, origin: 0 },
        },
        {
          name: "count",
          displayName: "Count",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        [42, 18, 5],
        [42, 19, 9],
        [43, 19, 2],
      ],
    );
    expect(registry.automatic(places.columns, resultStats(places))).toBe("map");
  });
});
