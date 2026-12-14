import { expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { noticeTexts } from "../src/index.ts";
import { draw, render } from "./helpers.ts";
import { drawingFaults } from "./read.ts";

const group: ColumnSpec = { name: "bucket", baseType: "string" };
const across: ColumnSpec = { name: "across", baseType: "string" };
const amount: ColumnSpec = {
  name: "amount",
  baseType: "integer",
  encoding: "string",
  kind: "aggregation",
  additive: true,
};
const base = 2n ** 53n;
const large = base + 1n;
const written = (n: bigint) => n.toLocaleString("en-US");
const total = (amounts: readonly bigint[]) => amounts.reduce((a, b) => a + b, 0n);

it("adds the 100 signed balances from the bounded table, including each level of a group", async () => {
  const amounts = Array.from({ length: 100 }, (_, i) => (i % 2 === 0 ? large : -base));
  const result = makeResult(
    [group, across, amount],
    amounts.map((v, i) => [i < 6 ? "A" : "B", i % 2 ? "X" : "Y", String(v)]),
  );
  for (const groupBy of [[], ["bucket", "across"]]) {
    const { drawing } = await draw("table", result, { totals: true, groupBy });
    const text = render(drawing, result);
    expect(text).toContain(`Total |  | ${written(total(amounts))}`);
    if (groupBy.length) expect(text).toContain(`A (6) |  | ${written(total(amounts.slice(0, 6)))}`);
  }
});

it("adds exact pivot cells, their row and column totals and the grand total", async () => {
  const rows = [
    ["B0", "A0", base + 667n],
    ["B0", "A1", large],
    ["B1", "A0", -base],
    ["B1", "A1", large],
  ] as const;
  const result = makeResult(
    [group, across, amount],
    rows.map(([a, b, v]) => [a, b, String(v)]),
  );
  const { drawing } = await draw("pivot", result, {
    rows: "bucket",
    pivot: "across",
    totals: true,
  });
  const lines = render(drawing, result).split("\n");
  for (const [i, key] of ["B0", "B1", "Total"].entries()) {
    const expected = ["A0", "A1", "Total"].map((other) =>
      written(
        total(
          rows
            .filter(([a, b]) => (i === 2 || a === key) && (other === "Total" || other === b))
            .map((row) => row[2]),
        ),
      ),
    );
    expect(lines[i + 1]?.split(" | ").slice(1)).toEqual(expected);
  }
});

it("keeps the last digit after decimal cancellation in a pivot and a table", async () => {
  const result = makeResult(
    [
      group,
      across,
      { ...amount, baseType: "decimal", display: { format: { number: ".4f", prefix: "$" } } },
    ],
    [
      ["A", "X", large + ".0001"],
      ["A", "X", "-" + large],
    ],
  );
  for (const type of ["table", "pivot"]) {
    const { drawing } = await draw(type, result, { totals: true });
    expect(render(drawing, result)).toContain("$0.0001");
  }
});

it("says when a source has already lost digits", async () => {
  const result = makeResult(
    [group, across, { ...amount, baseType: "decimal", encoding: "f64", lossy: true }],
    [
      ["A", "X", 1.1],
      ["B", "Y", 2],
    ],
  );
  for (const type of ["number", "bar", "table", "pivot"]) {
    const { notices } = await draw(type, result);
    expect(noticeTexts(notices).join(" ")).toMatch(/Amount.*approximate/i);
  }
});

it("says when a column's values arrived missing for being infinite or not a number", async () => {
  const when = { name: "seen", displayName: "Seen", baseType: "datetime" } as const;
  const result = makeResult(
    [group, { ...amount, baseType: "float", nonFinite: true }, { ...when, nonFinite: true }],
    [
      ["A", 1.5, Date.UTC(2026, 0, 1)],
      ["B", null, null],
    ],
  );
  const said = [
    "Some Amount values are infinite or cannot be shown, and appear as missing.",
    "Some Seen values are infinite or cannot be shown, and appear as missing.",
  ];
  for (const type of ["bar", "table"]) {
    const texts = noticeTexts((await draw(type, result)).notices);
    expect(texts).toEqual(expect.arrayContaining(type === "table" ? said : said.slice(0, 1)));
  }
  // A column that carries no such mark says nothing.
  const plain = makeResult(
    [group, { ...amount, baseType: "float" }],
    [
      ["A", 1.5],
      ["B", null],
    ],
  );
  expect(noticeTexts((await draw("table", plain)).notices).join(" ")).not.toContain("infinite");
});

it("uses the thirtieth decimal place of each period for a trend", async () => {
  const scale = 10n ** 30n;
  const periods = [scale + 1n, scale + 2n];
  const result = makeResult(
    [
      { name: "month", baseType: "datetime", unit: "month" },
      { ...amount, baseType: "decimal" },
    ],
    periods.map((v, i) => [Date.UTC(2026, i, 1), String(v).replace(/^1/, "1.")]),
  );
  const { drawing } = await draw("trend", result);
  if (drawing.kind !== "tile" || drawing.tile.type !== "trend") throw new Error("no trend");
  expect(drawingFaults(drawing, result)).toEqual([]);
  expect(drawing.tile.change).toBe(Number("1e-30"));
  expect(drawing.tile.changeText).toBe(`+0.${"0".repeat(27)}1%`);
});

it("compares exact values with a goal and a dial end even where the drawing rounds to them", async () => {
  const result = makeResult([amount], [[String(large)]]);
  const gauge = await draw("gauge", result, { min: 0, max: Number(base) });
  expect(gauge.drawing.issues?.some((one) => one.reason === "cut-off")).toBe(true);
  const below = makeResult([amount], [[String(base * 2n - 1n)]]);
  const { drawing } = await draw("progress", below, { goal: Number(2n * base) });
  if (drawing.kind !== "tile" || drawing.tile.type !== "progress") throw new Error("no progress");
  expect(drawing.tile.shareText).toEqual(">99.999%");
});

it("keeps a share short of its goal even when its ratio rounds to one", async () => {
  const goal = 2n ** 56n;
  const below = makeResult([amount], [[String(goal - 1n)]]);
  const { drawing } = await draw("progress", below, { goal: Number(goal) });
  if (drawing.kind !== "tile" || drawing.tile.type !== "progress") throw new Error("no progress");
  expect(drawingFaults(drawing, below)).toEqual([]);
  expect(drawing.tile.shareText).toBe(">99.999%");
});
