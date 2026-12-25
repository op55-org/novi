import { expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { noticeTexts, type StoredSettings } from "../src/index.ts";
import { draw, render } from "./helpers.ts";

/**
 * A sum of numbers that are each a double, and that no double holds: 2^53 - 1
 * and 2 make 2^53 + 1. Every chart that adds rows writes the sum itself.
 */
const LARGEST = Number.MAX_SAFE_INTEGER;
const SUM = "9,007,199,254,740,993";
const NEXT = "9,007,199,254,740,994";

const text = (name: string, more: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  baseType: "string",
  ...more,
});
const amount: ColumnSpec = {
  name: "amount",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
};
const DAY = Date.UTC(2026, 2, 3);

const titlesOf = (svg: string) =>
  [...svg.matchAll(/<title[^>]*>([^<]*)<\/title>/g)].map((match) => match[1] ?? "");

/** Two marks of two rows each, whose sums differ by one, and what a radar needs besides. */
type Place = readonly (string | number)[];
const CASES: Record<string, { columns: ColumnSpec[]; a: Place; b: Place; more?: Place }> = {
  pie: { columns: [text("name")], a: ["A"], b: ["B"] },
  treemap: { columns: [text("name")], a: ["A"], b: ["B"] },
  funnel: { columns: [text("name")], a: ["A"], b: ["B"] },
  radar: { columns: [text("name")], a: ["A"], b: ["B"], more: ["C"] },
  heatmap: { columns: [text("name"), text("other")], a: ["A", "x"], b: ["B", "x"] },
  calendar: { columns: [{ name: "day", baseType: "date" }], a: [DAY], b: [DAY + 86_400_000] },
  countries: {
    columns: [text("country", { semanticType: "country" })],
    a: ["France"],
    b: ["Spain"],
  },
};

for (const [type, { columns, a, b, more }] of Object.entries(CASES)) {
  it(`${type} writes the sum of two doubles that is none`, async () => {
    const result = makeResult(
      [...columns, amount],
      [[...a, LARGEST], [...a, 2], [...b, LARGEST], [...b, 3], ...(more ? [[...more, 1]] : [])],
    );
    const { drawing } = await draw(type, result);
    const words = titlesOf(render(drawing, result)).filter((title) => title.includes("9,007"));
    expect(words.filter((title) => title.includes(SUM))).not.toEqual([]);
    expect(words.filter((title) => title.includes(NEXT))).not.toEqual([]);
    for (const title of words)
      expect(title.match(/9,007(?:,\d{3})*/g)?.join(" ")).toMatch(/99[34]$/);
  });
}

for (const type of ["sunburst", "sankey", "treemap"]) {
  it(`${type} says which of its totals no double holds, and their digits`, async () => {
    const result = makeResult(
      [text("name"), text("other"), amount],
      [
        ["A", "x", LARGEST],
        ["A", "y", 2],
        ["B", "z", 5],
      ],
    );
    const settings: StoredSettings = type === "treemap" ? { path: ["name", "other"] } : {};
    const { notices } = await draw(type, result, settings);
    expect(noticeTexts(notices).join(" ")).toMatch(/approximate.*A 9,007,199,254,740,993/);
  });
}

it("a waterfall writes a balance that no double holds", async () => {
  const result = makeResult(
    [text("name"), amount],
    [
      ["A", LARGEST],
      ["B", 2],
    ],
  );
  const { drawing } = await draw("waterfall", result, { labels: "both" });
  expect(titlesOf(render(drawing, result)).join(" ")).toContain(`+2 · total ${SUM}`);
});

const table = () =>
  makeResult(
    [text("name"), text("other"), amount],
    [
      ["A", "x", LARGEST],
      ["A", "y", 2],
      ["B", "x", 1],
    ],
  );

it("a table's totals and its groups' add the digits", async () => {
  const written = async (settings: StoredSettings) => {
    const { drawing } = await draw("table", table(), settings);
    return render(drawing, table());
  };
  expect(await written({ totals: true })).toContain(`Total |  | ${NEXT}`);
  expect(await written({ totals: true, groupBy: ["name"] })).toContain(SUM);
});

it("a pivot's totals add the digits", async () => {
  const { drawing } = await draw("pivot", table(), {
    rows: "name",
    pivot: "other",
    totals: true,
  });
  const lines = render(drawing, table()).split("\n");
  expect(
    lines
      .find((line) => line.startsWith("A"))
      ?.split(" | ")
      .at(-1),
  ).toBe(SUM);
  expect(lines.at(-1)?.split(" | ").at(-1)).toBe(NEXT);
});

it("adds what adding doubles one by one loses", async () => {
  // Each 1 is lost beside 2^53, though the sum of the three is a double.
  const result = makeResult(
    [text("name"), amount],
    [
      ["A", LARGEST],
      ["A", 1],
      ["A", 1],
      ["A", 1],
      ["B", 1],
    ],
  );
  for (const type of ["pie", "table"]) {
    const { drawing } = await draw(
      type,
      result,
      type === "table" ? { groupBy: ["name"], totals: true } : {},
    );
    expect(render(drawing, result)).toContain("9,007,199,254,740,994");
  }
});

it("leaves sums that doubles hold as they are drawn", async () => {
  const result = makeResult(
    [text("name"), { ...amount, baseType: "float" }],
    [
      ["A", 0.1],
      ["A", 0.2],
      ["B", 0.4],
    ],
  );
  const { drawing, notices } = await draw("pie", result);
  if (drawing.kind !== "chart") throw new Error("no chart");
  expect(drawing.marks.pie?.members).toBeUndefined();
  expect(noticeTexts(notices)).toEqual([]);
  expect(render(drawing, result)).toContain("0.3");
});
