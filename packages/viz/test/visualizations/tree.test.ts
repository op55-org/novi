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
import { EMPTY } from "../../src/table.ts";
import { tree } from "../../src/visualizations/tree/definition.ts";
import { MOST_LEAVES } from "../../src/visualizations/tree/implementation.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, itemClick, registry, render } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(tree, {
  fits: fixtures.revenueByProduct,
  misfits: { result: fixtures.revenueByCategory, reason: /one inside the other/ },
  stored: { path: ["product__title", "product__category"], sort: "value", labels: false },
  resolvesTo: {
    path: ["product__title", "product__category"],
    value: "sum_total",
    sort: "value",
    labels: false,
  },
  gone: { path: [GONE, "product__category"] },
});

type Name = string | null;

/** Sales by region, city, and shop. */
const sales = (rows: readonly (readonly [Name, Name, Name, number | null])[]): ResultSet =>
  fixtures.makeResult(
    [
      { name: "region", displayName: "Region", baseType: "string" },
      { name: "city", displayName: "City", baseType: "string" },
      { name: "shop", displayName: "Shop", baseType: "string" },
      {
        name: "sales",
        displayName: "Sales",
        baseType: "float",
        kind: "aggregation",
        additive: true,
      },
    ],
    rows,
  );

const SHOPS = sales([
  ["North", "Oslo", "Harbor", 5],
  ["North", "Oslo", "Center", 7.5],
  ["North", "Bergen", "Quay", 3],
  ["South", "Rome", "Center", 4],
  [null, "Rome", null, 1],
]);

async function chart(result: ResultSet, settings: StoredSettings = {}) {
  const drawn = await draw("tree", result, settings);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  return { drawn, drawing: drawn.drawing };
}

const drawnAt = (drawing: ChartDrawing) => reported(drawing, { width: 640, height: 360 });

/** Each group drawn, by what its tooltip says of it. */
const said = (drawing: ChartDrawing): string[] =>
  (drawnAt(drawing).titles ?? []).map((title) => title.replaceAll("\n", " | "));

/** What a click on the group of these names, outermost first, stands for. */
function clicked(drawing: ChartDrawing, result: ResultSet, names: readonly string[]) {
  const { table, dimensions } = drawing.marks.tree ?? {};
  const item = drawnAt(drawing).listed?.items.find(
    ({ key }) => key === JSON.stringify(["tree", ...names]),
  );
  if (table === undefined || item === undefined) throw new Error("no such group");
  return clickedValues(
    itemClick(table, {
      markId: "tree",
      groups: names.map((value, level) => ({ field: dimensions?.[level] ?? "", value })),
      ...(item.row === undefined ? {} : { row: item.row }),
      positions: [...item.rows],
    }),
    { result, drawing },
  );
}

describe("a tree's groups", () => {
  it("are every level's, each with what the rows under it add up to, in one of all", async () => {
    const { drawing } = await chart(SHOPS);
    expect(said(drawing).sort()).toEqual(
      [
        "Total | Sales: 20.5",
        "North | Sales: 15.5",
        "North / Oslo | Sales: 12.5",
        "North / Oslo / Harbor | Sales: 5",
        "North / Oslo / Center | Sales: 7.5",
        "North / Bergen | Sales: 3",
        "North / Bergen / Quay | Sales: 3",
        "South | Sales: 4",
        "South / Rome | Sales: 4",
        "South / Rome / Center | Sales: 4",
        "(empty) | Sales: 1",
        "(empty) / Rome | Sales: 1",
        "(empty) / Rome / (empty) | Sales: 1",
      ].sort(),
    );
  });

  it("stand for the values that lead to them when clicked, and the groups their amount adds up", async () => {
    const { drawing } = await chart(SHOPS);
    const shop = (region: string, city: string, name: string) => [
      { column: "region", value: region },
      { column: "city", value: city },
      { column: "shop", value: name },
    ];
    expect(clicked(drawing, SHOPS, ["North", "Oslo"])).toEqual([
      { column: "region", value: "North" },
      { column: "city", value: "Oslo" },
      {
        column: "sales",
        of: [shop("North", "Oslo", "Harbor"), shop("North", "Oslo", "Center")],
        whole: true,
      },
    ]);
    // Around one group alone, a group is of the same rows as that one.
    expect(clicked(drawing, SHOPS, ["South", "Rome"])).toEqual([
      ...shop("South", "Rome", "Center"),
      { column: "sales", value: 4 },
    ]);
    expect(clicked(drawing, SHOPS, [EMPTY, "Rome", EMPTY])).toEqual([
      { column: "region", value: null },
      { column: "city", value: "Rome" },
      { column: "shop", value: null },
      { column: "sales", value: 1 },
    ]);
    // All of them: no value is the same in every row, and no row is left out.
    const [total, ...others] = clicked(drawing, SHOPS, []);
    expect(others).toEqual([]);
    expect(total).toMatchObject({ column: "sales", whole: true });
    expect(total && "of" in total ? total.of : []).toHaveLength(SHOPS.rowCount);
  });

  it("are said with their amounts to someone who cannot see them, the outermost ones", async () => {
    const { drawing } = await chart(SHOPS, { description: "Sales so far." });
    expect(readDrawing(render(drawing, SHOPS)).description).toBe(
      "Sales so far. Sales by Region: North 15.5, South 4, (empty) 1.",
    );
    const many = await chart(
      sales(Array.from({ length: 12 }, (_, row) => [`Region ${row}`, "Oslo", "Harbor", row + 1])),
      { path: ["region", "city"] },
    );
    expect(readDrawing(render(many.drawing, SHOPS)).description).toBe(
      `Sales by Region, the 10 largest: ${Array.from(
        { length: 10 },
        (_, at) => `Region ${11 - at} ${12 - at}`,
      ).join(", ")}.`,
    );
  });

  it("have no group of all around a single outermost one", async () => {
    const { drawing } = await chart(
      sales([
        ["North", "Oslo", "Harbor", 5],
        ["North", "Bergen", "Quay", 3],
      ]),
    );
    expect(said(drawing)).toContain("North | Sales: 8");
    expect(said(drawing).some((text) => text.startsWith("Total"))).toBe(false);
  });

  it("count rows where no measure is chosen", async () => {
    const { drawing } = await chart(SHOPS, { value: null, path: ["region", "city"] });
    expect(said(drawing)).toContain("North / Oslo | Rows: 2");
  });

  it("take no more rows than there is room for, whichever level has too many", async () => {
    // A row is a group with none drawn inside it: here a region of one city, each its own size.
    const alone = Array.from({ length: 200 }, (_, at): [string, string, string, number] => [
      `R${at}`,
      `C${at}`,
      "S",
      at + 1,
    ]);
    const wide = await chart(sales(alone), { path: ["region", "city"] });
    const regions = Array.from({ length: MOST_LEAVES }, (_, at) => `R${199 - at}`).reverse();
    expect(said(wide.drawing)).toHaveLength(1 + 2 * MOST_LEAVES);
    expect(said(wide.drawing)).toContain("Total | Sales: 20,100");
    expect(said(wide.drawing).filter((text) => /^R\d+ \|/.test(text))).toEqual(
      regions.map((name) => `${name} | Sales: ${Number(name.slice(1)) + 1}`),
    );
    expect(noticeTexts(wide.drawn.notices)).toEqual([
      `${200 - MOST_LEAVES} rows are of smaller groups, drawn as part of the group around them.`,
    ]);
  });

  it("keep a small outermost one before a larger one inside another", async () => {
    const shops = Array.from(
      { length: 2 * MOST_LEAVES },
      (_, at): [string, string, string, number] => ["North", `C${at}`, "S", 100],
    );
    const { drawing } = await chart(sales([...shops, ["South", "Rome", "Center", 1]]), {
      path: ["region", "city"],
    });
    const texts = said(drawing);
    expect(texts).toContain("South | Sales: 1");
    // North's cities, with South for the last row.
    expect(texts.filter((text) => text.startsWith("North /"))).toHaveLength(MOST_LEAVES - 1);
  });

  it("past the most drawn are in the group around them alone, which keeps its sum", async () => {
    const count = MOST_LEAVES + 2;
    const result = sales(
      Array.from({ length: count }, (_, row) => [
        "North",
        `City ${row % 2}`,
        `Shop ${row}`,
        row + 1,
      ]),
    );
    const { drawn, drawing } = await chart(result);
    expect(noticeTexts(drawn.notices)).toEqual([
      "2 rows are of smaller groups, drawn as part of the group around them.",
    ]);
    const texts = said(drawing);
    expect(texts).toContain(
      `North | Sales: ${((count * (count + 1)) / 2).toLocaleString("en-US")}`,
    );
    expect(texts.some((text) => text.startsWith("North / City 0 / Shop 0 |"))).toBe(false);
    expect(texts.some((text) => text.startsWith("North / City 0 / Shop 2 |"))).toBe(true);
  });

  it("past the most drawn are no group of their own where a missing name is one", async () => {
    const missing = { display: { includeMissingCategory: true, missing: "Unknown" } };
    const result = sales([
      ["South", null, "Quay", 100],
      ...Array.from({ length: MOST_LEAVES + 2 }, (_, at): [string, string, string, number] => [
        "North",
        `City ${at}`,
        "S",
        at + 1,
      ]),
    ]);
    const { drawing } = await chart(result, {
      path: ["region", "city"],
      columns: { region: missing, city: missing },
    });
    expect(said(drawing).filter((text) => text.includes("Unknown"))).toEqual([
      "South / Unknown | Sales: 100",
    ]);
  });

  it("are left out with no amount or one below zero, and counted", async () => {
    const { drawn } = await chart(
      sales([
        ["North", "Oslo", "Harbor", 5],
        ["North", "Oslo", "Center", null],
        ["South", "Rome", "Center", -2],
      ]),
    );
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has no Sales and is not shown.",
      "1 row has a negative Sales and is not shown.",
    ]);
  });
});

describe("a tree's group of nothing", () => {
  it("is drawn and named, says 0, and is clicked for its rows", async () => {
    const result = sales([
      ["North", "Oslo", "Harbor", 5_000_000],
      ["South", "Rome", "Center", 0],
      ["South", "Rome", "Quay", 0],
    ]);
    const { drawing } = await chart(result);
    expect(said(drawing)).toEqual([
      "Total | Sales: 5,000,000",
      "North | Sales: 5,000,000",
      "North / Oslo | Sales: 5,000,000",
      "North / Oslo / Harbor | Sales: 5,000,000",
      "South | Sales: 0",
      "South / Rome | Sales: 0",
      "South / Rome / Center | Sales: 0",
      "South / Rome / Quay | Sales: 0",
    ]);
    expect(readDrawing(render(drawing, result)).texts).toContain("Quay");
    expect(clicked(drawing, result, ["South", "Rome", "Quay"])).toEqual([
      { column: "region", value: "South" },
      { column: "city", value: "Rome" },
      { column: "shop", value: "Quay" },
      { column: "sales", value: 0 },
    ]);
  });

  it("is drawn where there is nothing else", async () => {
    const { drawing } = await chart(
      sales([
        ["North", "Oslo", "Harbor", 0],
        ["South", "Rome", "Center", 0],
      ]),
    );
    expect(said(drawing)).toHaveLength(7);
    expect(said(drawing)[0]).toBe("Total | Sales: 0");
  });
});

describe("a tree of no group", () => {
  it("says no amounts", async () => {
    const none = sales([["North", "Oslo", "Harbor", null]]);
    expect(readDrawing(render((await chart(none)).drawing, none)).description).toBe(
      "1 row has no Sales and is not shown.",
    );
  });
});

describe("the order of a tree's groups", () => {
  const rows = sales([
    [null, "Rome", "Center", 1],
    ["North", null, "Harbor", 2],
    ["North", "Oslo", "Center", 3],
    ["West", "Lyon", "Center", 9],
  ]);
  const regions = async (sort: string) =>
    said((await chart(rows, { sort, path: ["region", "city"] })).drawing).map(
      (text) => text.split(" | ")[0],
    );

  it("is the results', the empty one last", async () => {
    expect(await regions("input")).toEqual([
      "Total",
      "North",
      "North / Oslo",
      "North / (empty)",
      "West",
      "West / Lyon",
      "(empty)",
      "(empty) / Rome",
    ]);
  });

  it("is the largest first by exact amounts where asked, at every level", async () => {
    const near = fixtures.makeResult(
      [
        { name: "region", displayName: "Region", baseType: "string" },
        { name: "city", displayName: "City", baseType: "string" },
        {
          name: "sales",
          displayName: "Sales",
          baseType: "decimal",
          encoding: "string",
          kind: "aggregation",
          additive: true,
        },
      ],
      [
        [null, "Rome", "1"],
        ["North", "Oslo", "9007199254740992"],
        ["South", "Bari", "1"],
        ["South", "Rome", "9007199254740992"],
        ["North", null, "0"],
        ["North", "Bergen", "0"],
      ],
    );
    const { drawing } = await chart(near, { sort: "value", path: ["region", "city"] });
    expect(said(drawing).map((text) => text.split(" | ")[0])).toEqual([
      "Total",
      "South",
      "South / Rome",
      "South / Bari",
      "North",
      "North / Oslo",
      "North / Bergen",
      "North / (empty)",
      "(empty)",
      "(empty) / Rome",
    ]);
    expect(readDrawing(render(drawing, near)).description).toMatch(
      /: South .*, North .*, \(empty\) 1\.$/,
    );
  });
});

describe("a tree's fit", () => {
  it("is for groupings one inside the other, under a treemap's, never automatic", () => {
    const nested = fixtures.revenueByProduct();
    const crossed = fixtures.revenueByCategoryAndStatus();
    const score = (result: ResultSet, id: string) => {
      const suitability = registry.get(id)?.suitability(result.columns, resultStats(result));
      return suitability?.fits ? suitability.score : 0;
    };
    expect(score(nested, "tree")).toBeLessThan(score(nested, "treemap"));
    expect(score(crossed, "tree")).toBeLessThan(score(nested, "tree"));
    for (const result of [nested, crossed]) {
      expect(registry.automatic(result.columns, resultStats(result))).not.toBe("tree");
    }
  });
});
