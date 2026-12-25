import { type ResultSet, valueAt } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { drawWith, resultStats, type StoredSettings } from "../src/index.ts";
import { registry, staticContext } from "./helpers.ts";
import { edgesOf } from "./layers.ts";
import { reported } from "./omissions.ts";
import { crowdedColumn } from "./placed.ts";
import { drawingFaults, SIZE } from "./read.ts";

/**
 * How the suite reads a drawing whose places crowd, a pixel or less apart:
 * the smallest results it once read otherwise than they are drawn, and
 * drawings of other rows than they say, which it must still refuse.
 */

const ALL = fixtures.rawOrders(800);
const MEASURES = ["quantity", "total", "discount"];

/** Some of 800 orders, by their ids; each order's numbers those of the order `from` gives. */
function orders(ids: readonly number[], from: (id: number) => number = (id) => id): ResultSet {
  const of = (id: number, name: string) => {
    const data = ALL.data[ALL.columns.findIndex((column) => column.name === name)];
    return data === undefined ? null : valueAt(data, id - 1001);
  };
  return fixtures.makeResult(
    ALL.columns,
    ids.map((id) =>
      ALL.columns.map(({ name }) => of(MEASURES.includes(name) ? from(id) : id, name)),
    ),
  );
}

/** What the suite says of a chart of a result drawn as another's would be. */
async function read(id: string, settings: StoredSettings, right: ResultSet, wrong = right) {
  const implementation = await registry.load(id);
  const draw = (result: ResultSet) => {
    const drawn = drawWith(
      implementation,
      id,
      result,
      settings,
      staticContext(),
      resultStats(result),
    );
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    return { drawing: drawn.drawing, settings: drawn.settings };
  };
  const own = draw(right);
  return drawingFaults(
    own.drawing,
    right,
    settings,
    own.settings,
    reported(draw(wrong).drawing, SIZE),
  );
}

const next = (ids: readonly number[]) => (id: number) =>
  ids[(ids.indexOf(id) + 1) % ids.length] ?? id;
const swapped = (a: number, b: number) => (id: number) => (id === a ? b : id === b ? a : id);

describe("bars whose places crowd", () => {
  const ROW = { legend: "bottom" };
  /** Order 1345 stands a thousandth of a pixel past a column's edge: read to a tenth, on it. */
  const NINE = [1001, 1002, 1343, 1344, 1345, 1346, 1347, 1795, 1800];

  it("are read on whichever side of a column's edge they are drawn", async () => {
    expect(await read("row", ROW, orders(NINE))).toEqual([]);
    expect(await read("row", ROW, ALL)).toEqual([]);
  });

  it("are refused drawn one row off", async () => {
    const wrong = await read("row", ROW, orders(NINE), orders(NINE, next(NINE)));
    expect(wrong).toEqual([expect.stringContaining("have no bar of their length")]);
  });

  it("are refused where two rows change places, one of them at the edge", async () => {
    const wrong = await read("row", ROW, orders(NINE), orders(NINE, swapped(1345, 1347)));
    expect(wrong).toEqual([expect.stringContaining("have no bar of their length")]);
    const among = Array.from({ length: 800 }, (_, index) => 1001 + index);
    const many = await read("row", ROW, ALL, orders(among, swapped(1345, 1360)));
    expect(many).toEqual([expect.stringContaining("have no bar of their length")]);
  });

  it("are read by a place that stands apart, where its column would be if it did not", async () => {
    // 1659 and 1669 stand so near the least gap that they read as crowded too.
    const three = [1048, 1659, 1669];
    expect(await read("row", ROW, orders(three))).toEqual([]);
    const wrong = await read("row", ROW, orders(three), orders(three, swapped(1659, 1669)));
    expect(wrong).toEqual([expect.stringContaining("have no bar of their length")]);
  });

  it("may stand in either of two columns where their pixel reads at the edge, and in one elsewhere", () => {
    // Columns of three pixels, from 8.
    const standing = crowdedColumn([188.2, 189, 191, 192.5, 193.1], 3, 8, 305);
    expect(standing(191).columns).toEqual([
      { from: 188, to: 191 },
      { from: 191, to: 194 },
    ]);
    expect(standing(192.5).columns).toEqual([{ from: 191, to: 194 }]);
    expect(standing(192.5).apart).toBe(false);
  });

  it("may be crowded or not where their gap reads at the least one", () => {
    // Bars three a place are a pixel wide from a gap of 4.17 pixels.
    const at = (gap: number) => crowdedColumn([21, 21 + gap, 21 + 2 * gap], 3, 8, 305)(21);
    expect(at(4.2)).toMatchObject({ apart: true, columns: [{ from: 20, to: 23 }] });
    expect(at(5)).toMatchObject({ apart: true, columns: [] });
    expect(at(3)).toMatchObject({ apart: false, columns: [{ from: 20, to: 23 }] });
  });
});

describe("areas whose places crowd", () => {
  const AREA = { x: "created_at", y: MEASURES, series: "id" };
  /** Orders 1759, 1637, and 1265 stand within half a pixel: an edge leaves out a point the other has. */
  const THIRTEEN = [1251, 1265, 1266, 1267, 1268, 1269, 1270, 1271, 1637, 1647, 1759, 1762, 1765];

  it("are read by the row a top and a bottom are of", async () => {
    expect(await read("area", AREA, orders(THIRTEEN))).toEqual([]);
  });

  it("are refused drawn one order off", async () => {
    const wrong = await read("area", AREA, orders(THIRTEEN), orders(THIRTEEN, next(THIRTEEN)));
    expect(wrong.join("\n")).toContain("have no area");
  });

  it("are refused where two orders in one pixel column change places", async () => {
    const wrong = await read("area", AREA, orders(THIRTEEN), orders(THIRTEEN, swapped(1637, 1265)));
    expect(wrong.join("\n")).toContain("have no area");
  });

  it("are read each at its own rows' places where they stand on nothing", async () => {
    // Each status has its own orders, and runs straight past the times of the others'.
    const settings = { x: "created_at", y: ["total"], series: "status", stack: "none" };
    const ids = Array.from({ length: 40 }, (_, index) => 1001 + index * 7);
    expect(await read("area", settings, orders(ids))).toEqual([]);
    const off = await read("area", settings, orders(ids), orders(ids, next(ids)));
    expect(off.join("\n")).toContain("have no area");
    const fewer = ids.filter((id) => id !== 1141);
    const more = await read("area", settings, orders(fewer), orders(ids));
    expect(more.join("\n")).toMatch(/areas of #\w+ are drawn .* thick, standing for no value/);
  });

  it("part at the right end, where several points are written there too", () => {
    const point = (x: number, y: number): [number, number] => [x, y];
    const outline = [point(1, 5), point(9, 4), point(9, 2), point(9, 8), point(9, 9), point(1, 9)];
    const [upper, lower] = edgesOf(outline);
    // The first there is of one edge and the last of the other; those between, of either.
    expect(upper).toEqual([point(1, 5), point(9, 4), point(9, 2), point(9, 8)]);
    expect(lower).toEqual([point(1, 9), point(9, 9), point(9, 8), point(9, 2)]);
  });
});

describe("lines whose places crowd", () => {
  const LINE = { x: "created_at", y: ["total"] };
  /** Orders 1759, 1637, and 1265 stand within one pixel column: a line leaves out the middle one. */
  const SOME = [1251, 1265, 1266, 1267, 1268, 1269, 1270, 1271, 1637, 1647, 1759, 1762, 1765];

  it("are read by the rows of a pixel column, one between the others passed over", async () => {
    expect(await read("line", LINE, orders(SOME))).toEqual([]);
    expect(await read("line", LINE, ALL)).toEqual([]);
  });

  it("are refused drawn one order off, and where two orders change places", async () => {
    for (const from of [next(SOME), swapped(1251, 1271)]) {
      const wrong = await read("line", LINE, orders(SOME), orders(SOME, from));
      expect(wrong.join("\n")).toContain("have no point on the line");
    }
    const among = Array.from({ length: 800 }, (_, index) => 1001 + index);
    const many = await read("line", LINE, ALL, orders(among, swapped(1345, 1360)));
    expect(many.join("\n")).toContain("have no point on the line");
  });
});
