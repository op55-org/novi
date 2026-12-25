import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  EMPTY,
  noticeTexts,
  resultStats,
  type StoredSettings,
} from "../../src/index.ts";
import { violin } from "../../src/visualizations/violin/definition.ts";
import { MOST_VIOLINS } from "../../src/visualizations/violin/implementation.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { axisMap, readDrawing } from "../drawn.ts";
import { draw, itemClick, registry } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(violin, {
  fits: () => fixtures.rawOrders(200),
  misfits: { result: fixtures.revenueByCategory, reason: /not a summary/ },
  stored: { x: "status", y: "discount", box: false, width: "rows" },
  resolvesTo: { x: "status", y: "discount", box: false, width: "rows" },
  gone: { y: GONE },
});

const SIZE = { width: 960, height: 540 };

/** Rows of a name and an amount. */
const amounts = (rows: readonly (readonly [string | null, number | string | null])[], more = {}) =>
  fixtures.makeResult(
    [
      { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
      {
        name: "amount",
        displayName: "Amount",
        baseType: "float",
        kind: "raw",
        role: "measure",
        ...more,
      },
    ],
    rows,
  );

/** Amounts of teams of different sizes and spreads, from a seeded generator. */
function teams(sizes: Readonly<Record<string, number>>): ResultSet {
  const next = fixtures.random(17);
  const rows = Object.entries(sizes).flatMap(([team, size], at) =>
    Array.from({ length: size }, (_, index): [string, number] => [
      team,
      // Two humps in every other team, so a shape is more than its quartiles.
      (at + 1) * 20 +
        (next() + next() + next()) * 10 * (at + 1) +
        (at % 2 === 1 && index % 3 === 0 ? 120 : 0),
    ]),
  );
  // Mixed, as a table's rows come.
  return amounts(
    rows
      .map((row, index) => ({ row, key: (index * 7919) % rows.length }))
      .sort((a, b) => a.key - b.key)
      .map(({ row }) => row),
  );
}

async function chart(result: ResultSet, settings: StoredSettings = {}) {
  const drawn = await draw("violin", result, settings);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  return { drawn, drawing: drawn.drawing };
}

interface Outline {
  /** Its values along the axis, and how far it reaches to the right of its center there, in pixels. */
  points: { value: number; half: number }[];
  title: string;
}

/** Each violin's outline, by its group's name, read from the SVG through the value axis' ticks. */
function outlines(drawing: ChartDrawing): Map<string, Outline> {
  const svg = renderToSVG({ ...drawing.options, ...SIZE }, { tooltip: "title" });
  const valueAt = axisMap(readDrawing(svg.replace(/<title>[^<]*<\/title>/g, "")), "left");
  if (valueAt === undefined) throw new Error("no value axis");
  const out = new Map<string, Outline>();
  for (const [, title = "", path = ""] of svg.matchAll(
    /<title>([^<]*)<\/title><path d="([^"]*)"/g,
  )) {
    const corners = [...path.matchAll(/[ML]([-\d.]+) ([-\d.]+)/g)].map(
      ([, x, y]) => [Number(x), Number(y)] as const,
    );
    const xs = corners.map(([x]) => x);
    const center = (Math.min(...xs) + Math.max(...xs)) / 2;
    out.set(title.split("\n")[0] ?? "", {
      title,
      points: corners
        .filter(([x]) => x >= center)
        .map(([x, y]) => ({ value: valueAt(y), half: x - center })),
    });
  }
  return out;
}

/** The sum of a normal curve about each value, worked out plainly: R's rule for how wide, every value summed. */
function densityOf(values: readonly number[]): (at: number) => number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const mean = sorted.reduce((sum, value) => sum + value, 0) / n;
  const deviation = Math.sqrt(
    sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1),
  );
  const spread = Math.min(deviation, (quantile(sorted, 0.75) - quantile(sorted, 0.25)) / 1.34);
  const width = 0.9 * spread * n ** -0.2;
  return (at) =>
    sorted.reduce((sum, value) => sum + Math.exp(-0.5 * ((at - value) / width) ** 2), 0) /
    (n * width * Math.sqrt(2 * Math.PI));
}

/** A quantile between the two values around it. */
function quantile(sorted: readonly number[], share: number): number {
  const at = (sorted.length - 1) * share;
  const low = Math.floor(at);
  const from = sorted[low] ?? 0;
  return from + ((sorted[low + 1] ?? from) - from) * (at - low);
}

/** The amounts of each team of a result. */
function byTeam(result: ResultSet): Map<string, number[]> {
  const [names, values] = result.data as [string[], number[]];
  const out = new Map<string, number[]>();
  names.forEach((name, row) => {
    out.set(name, [...(out.get(name) ?? []), values[row] ?? 0]);
  });
  return out;
}

describe("a violin's shape", () => {
  it("is as wide at each value as its rows are dense there, from its least value to its greatest", async () => {
    const result = teams({ A: 300, B: 240, C: 60 });
    const { drawing } = await chart(result);
    const drawn = outlines(drawing);
    expect([...drawn.keys()].sort()).toEqual(["A", "B", "C"]);
    for (const [team, values] of byTeam(result)) {
      const { points } = drawn.get(team) ?? { points: [] };
      const density = densityOf(values);
      const [least, most] = [Math.min(...values), Math.max(...values)];
      const at = points.map((point) => point.value);
      const pixel = 1;
      expect(Math.abs(Math.min(...at) - least), team).toBeLessThan(pixel);
      expect(Math.abs(Math.max(...at) - most), team).toBeLessThan(pixel);
      const peak = Math.max(...points.map((point) => density(point.value)));
      const widest = Math.max(...points.map((point) => point.half));
      for (const { value, half } of points) {
        // Within two hundredths of its widest: the tenth of a pixel written, and the value's.
        expect(Math.abs(half / widest - density(value) / peak), `${team} at ${value}`).toBeLessThan(
          0.02,
        );
      }
    }
  });

  it("is as wide for each group, or by how many rows it has", async () => {
    const result = teams({ A: 300, B: 150, C: 30 });
    const widest = (drawing: ChartDrawing) =>
      new Map(
        [...outlines(drawing)].map(([team, { points }]) => [
          team,
          Math.max(...points.map((point) => point.half)),
        ]),
      );
    const same = widest((await chart(result)).drawing);
    expect(same.get("B")).toBeCloseTo(same.get("A") ?? 0, 0);
    expect(same.get("C")).toBeCloseTo(same.get("A") ?? 0, 0);
    const rows = widest((await chart(result, { width: "rows" })).drawing);
    expect(rows.get("A")).toBeCloseTo(same.get("A") ?? 0, 0);
    expect((rows.get("B") ?? 0) / (rows.get("A") ?? 1)).toBeCloseTo(0.5, 1);
    expect((rows.get("C") ?? 0) / (rows.get("A") ?? 1)).toBeCloseTo(0.1, 1);
  });

  it("says its median, quartiles, ends, and rows as they are", async () => {
    const values = [3, 9, 4, 1, 7, 12, 5];
    const { drawing } = await chart(amounts(values.map((value) => ["A", value])));
    // In order 1, 3, 4, 5, 7, 9, 12.
    expect(outlines(drawing).get("A")?.title).toBe(
      "A\nAmount: median 5, quartiles 3.5 to 8, values from 1 to 12, 7 values",
    );
  });

  it("writes what lies between two whole numbers as that, unless someone chose how they are written", async () => {
    const result = amounts(
      [4, 5, 7, 8].map((value) => ["A", value]),
      { baseType: "integer" },
    );
    expect(outlines((await chart(result)).drawing).get("A")?.title).toBe(
      "A\nAmount: median 6, quartiles 4.75 to 7.25, values from 4 to 8, 4 values",
    );
    const chosen = { amount: { display: { format: { maximumFractionDigits: 0 } } } };
    expect(outlines((await chart(result, { columns: chosen })).drawing).get("A")?.title).toBe(
      "A\nAmount: median 6, quartiles 5 to 7, values from 4 to 8, 4 values",
    );
  });

  it("draws no amounts past those the rows have: no violin of amounts above zero reaches below it", async () => {
    const { drawing } = await chart(teams({ A: 40 }));
    expect(drawing.options.marks[0]?.spec).toMatchObject({ cut: 0 });
  });
});

describe("a violin of whole numbers past what a double holds", () => {
  const BIG = 2n ** 53n;
  const large = (rows: readonly (readonly [string, bigint])[]) =>
    fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
        {
          name: "large",
          displayName: "Large",
          baseType: "integer",
          kind: "raw",
          role: "measure",
          encoding: "string",
        },
      ],
      rows.map(([team, value]) => [team, value.toString()]),
    );

  it("says its median and quartiles to the last digit", async () => {
    const { drawn, drawing } = await chart(
      large([1n, 101n, 204n, 311n].map((more) => ["A", BIG + more])),
    );
    // In order …993, …1093, …1196, …1303: a quarter, half, and three quarters between them.
    expect(reported(drawing, SIZE).titles?.[0]).toBe(
      "A\nLarge: median 9,007,199,254,741,144.5, quartiles 9,007,199,254,741,068 to 9,007,199,254,741,222.75, values from 9,007,199,254,740,993 to 9,007,199,254,741,303, 4 values",
    );
    expect(noticeTexts(drawn.notices)).toEqual([]);
  });

  it("says so, with the exact ones, where a value of its rows stands at a quartile's double", async () => {
    const { drawn } = await chart(
      large([
        ["A", BIG],
        ["A", BIG + 1n],
        ["B", BIG + 40n],
        ["B", BIG + 40n],
      ]),
    );
    expect(noticeTexts(drawn.notices)).toEqual([
      "Some Large labels and totals are approximate. From the original values: A: median 9,007,199,254,740,992.5, quartiles 9,007,199,254,740,992.25 to 9,007,199,254,740,992.75.",
    ]);
  });
});

describe("a violin's groups", () => {
  it("are in the order rows first hold them, the empty one last, one with no numbers in its place", async () => {
    const result = amounts([
      ["C", 1],
      [null, 2],
      ["A", null],
      ["C", 3],
      ["B", 4],
      [null, 6],
      ["B", 5],
    ]);
    const { drawn, drawing } = await chart(result);
    expect(drawing.options.x).toMatchObject({ domain: ["C", "A", "B", EMPTY] });
    expect([...outlines(drawing).keys()].sort()).toEqual(["(empty)", "B", "C"]);
    expect(noticeTexts(drawn.notices)).toEqual(["1 row has no Amount and is not shown."]);
  });

  it("past the most drawn are those with the fewest rows, their rows counted", async () => {
    // Team 1 has one row, and each after it one more; Team 1 has two with no number besides.
    const rows = Array.from({ length: MOST_VIOLINS + 2 }, (_, index) =>
      Array.from({ length: index + 1 }, (_, at): [string, number] => [`Team ${index + 1}`, at]),
    ).flat();
    const result = amounts([...rows, ["Team 1", null], ["Team 1", null]]);
    const { drawn, drawing } = await chart(result);
    const shown = [...outlines(drawing).keys()];
    expect(shown).toHaveLength(MOST_VIOLINS);
    expect(shown).not.toContain("Team 1");
    expect(shown).not.toContain("Team 2");
    expect(noticeTexts(drawn.notices)).toEqual([
      "2 rows have no Amount and are not shown.",
      `3 rows are not shown: their Team is not among the ${MOST_VIOLINS} with the most rows.`,
    ]);
    // As many as there is room for are all drawn.
    const most = Array.from({ length: MOST_VIOLINS }, (_, at): [string, number] => [`T ${at}`, at]);
    expect((await chart(amounts(most))).drawn.notices).toEqual([]);
  });

  it("stand for their rows when clicked, the empty one for rows with none", async () => {
    const result = amounts([
      ["A", 1],
      ["A", 2],
      [null, 3],
    ]);
    const { drawing } = await chart(result);
    const info = drawing.marks.violins;
    if (info === undefined) throw new Error("no violins");
    const click = (value: string, positions: number[]) =>
      clickedValues(
        itemClick(info.table, {
          markId: "violins",
          groups: [{ field: "team", value }],
          positions,
        }),
        { result, drawing },
      );
    expect(click("A", [0, 1])).toEqual([{ column: "team", value: "A" }]);
    expect(click(EMPTY, [2])).toEqual([{ column: "team", value: null }]);
  });
});

describe("a violin's fit", () => {
  const score = (result: ResultSet, id = "violin") => {
    const suitability = registry.get(id)?.suitability(result.columns, resultStats(result));
    return suitability?.fits ? suitability.score : undefined;
  };

  it("is under the box plot's, which it never pushes aside, and is never automatic", () => {
    for (const result of [fixtures.rawOrders(400), fixtures.rawOrders(30), fixtures.rawOrders(5)]) {
      expect(score(result)).toBeLessThan(score(result, "boxplot") ?? 0);
      expect(registry.automatic(result.columns, resultStats(result))).toBe("table");
    }
  });

  it("is low where no grouping gives its values enough rows for a shape", () => {
    const each = amounts(Array.from({ length: 60 }, (_, at) => [`Team ${at}`, at]));
    expect(score(each)).toBeLessThan(0.1);
    expect(score(teams({ A: 40, B: 40 }))).toBeGreaterThan(0.3);
  });
});
