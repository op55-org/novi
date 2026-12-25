import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
} from "../../src/index.ts";
import {
  cellsFor,
  cutOf,
  endOf,
  roundWidth,
  startOf,
} from "../../src/visualizations/density/cells.ts";
import { density } from "../../src/visualizations/density/definition.ts";
import { levelsOf } from "../../src/visualizations/density/field.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { handed } from "../handed.ts";
import { draw, itemClick, registry, staticContext } from "../helpers.ts";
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
      { column: "items", from: 3, to: 4 },
      { column: "price", from: 8, to: 10, closed: true },
    ]);
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "items", from: 1, to: 2 },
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
  const cut = (values: number[], count: number, baseType: "float" | "integer" = "float") =>
    cutOf(
      { ...PRICE, role: "measure", baseType },
      values,
      new Uint8Array(values.length).fill(1),
      count,
    );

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
      const { width } = own.binning;
      for (const value of values) {
        const start = startOf(own, value);
        const end = endOf(own, start);
        expect(start <= value && (value < end || value === own.high)).toBe(true);
        expect(Math.abs(start / width - Math.round(start / width))).toBeLessThan(1e-6);
        expect(start).toBeGreaterThanOrEqual(own.low);
        expect(end).toBeLessThanOrEqual(own.high);
      }
    }
  });

  it("gives whole numbers cells no narrower than one, the last its own", () => {
    const own = cut([1, 2, 3, 4, 5], 30, "integer");
    expect(own).toMatchObject({ binning: { width: 1 }, closed: undefined, low: 1, high: 6 });
  });

  it("ends numbers of the largest size in finite cells", () => {
    const own = cut([-1.7e308, 1.7e308], 20);
    expect(Number.isFinite(own.binning.width)).toBe(true);
    expect(own.binning.width).toBeGreaterThan(0);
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
    expect(clicked(drawing, result, 0)).toEqual([
      { column: "total_bins", from: 0, to: 20 },
      { column: "discount_bins", from: 0, to: 4 },
    ]);
  });

  it("are drawn automatically, for any number of rows behind them", () => {
    expect(registry.automatic(result.columns, resultStats(result))).toBe("density");
  });
});

describe("contours", () => {
  /** The surface a drawing's contours are of: each place, and its value. */
  function surface(drawing: ChartDrawing) {
    const mark = drawing.options.marks.map(handed).find((one) => one?.spec.id === "contours");
    if (mark === undefined) throw new Error("no contours");
    const read = (field: string) => mark.table.numbers(field);
    return { x: read("x"), y: read("y"), value: read("value"), spec: mark.spec };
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
    // Spread, not lost: the surface over all its places holds every row.
    const along = [...new Set(drawn.x)].length;
    const up = [...new Set(drawn.y)].length;
    let held = 0;
    for (let at = 0; at < drawn.value.length; at++) {
      const column = at % along;
      const row = Math.floor(at / along);
      // Places at the edges stand for half a step each way.
      const part = (column % (along - 1) === 0 ? 0.5 : 1) * (row % (up - 1) === 0 ? 0.5 : 1);
      held += (drawn.value[at] ?? 0) * part;
    }
    const share = ((highX - lowX) / (along - 1) / width) * ((highY - lowY) / (up - 1) / height);
    expect(held * share).toBeCloseTo(400, 0);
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
  it("hold every row once, and name none of them when clicked", async () => {
    const result = fixtures.rawOrders(600);
    const { drawing } = await chart(result, { x: "total", y: "discount", shape: "hexagons" });
    const { listed } = reported(drawing, { width: 640, height: 360 });
    const rows = (listed?.items ?? []).flatMap((item) => [...item.rows]);
    expect(rows.sort((a, b) => a - b)).toEqual(Array.from({ length: 600 }, (_, row) => row));
    expect(clicked(drawing, result, 0)).toEqual([]);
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
