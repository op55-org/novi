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

const SIZE: ColumnSpec = {
  name: "size",
  baseType: "integer",
  kind: "breakout",
  binning: { width: 2, origin: 0 },
};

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

/**
 * Every way a chart says a sum says the same one. `places` are what three
 * rows stand at; the numbers a chart may say are the rows' own, those of
 * its marks, its running totals, and the whole, all worked out here from
 * the digits. A number Herceg can only write from a double is marked "≈",
 * or is the histogram's own sentence, and the true one stands beside it.
 */
const SAID: Record<
  string,
  { columns: ColumnSpec[]; places: Place[]; settings?: StoredSettings; whole: boolean }
> = {
  waterfall: {
    columns: [text("name")],
    places: [["A"], ["B"], ["C"]],
    settings: { labels: "both" },
    whole: true,
  },
  pie: { columns: [text("name")], places: [["A"], ["B"], ["C"]], whole: true },
  treemap: { columns: [text("name")], places: [["A"], ["B"], ["C"]], whole: true },
  sunburst: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["A", "y"],
      ["B", "z"],
    ],
    whole: true,
  },
  histogram: { columns: [SIZE], places: [[0], [2], [4]], whole: true },
  sankey: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["B", "x"],
      ["C", "x"],
    ],
    whole: true,
  },
  tree: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["A", "y"],
      ["B", "z"],
    ],
    whole: false,
  },
  network: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["B", "x"],
      ["C", "x"],
    ],
    whole: false,
  },
  density: {
    columns: [SIZE, { ...SIZE, name: "weight" }],
    places: [
      [0, 0],
      [2, 0],
      [4, 0],
    ],
    whole: false,
  },
  funnel: { columns: [text("name")], places: [["A"], ["B"], ["C"]], whole: false },
  radar: { columns: [text("name")], places: [["A"], ["B"], ["C"]], whole: false },
  heatmap: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["B", "x"],
      ["C", "x"],
    ],
    whole: false,
  },
  calendar: {
    columns: [{ name: "day", baseType: "date" }],
    places: [[DAY], [DAY + 86_400_000], [DAY + 2 * 86_400_000]],
    whole: false,
  },
  countries: {
    columns: [text("country", { semanticType: "country" })],
    places: [["France"], ["Spain"], ["Italy"]],
    whole: false,
  },
  bar: {
    columns: [text("name"), text("other")],
    places: [
      ["A", "x"],
      ["A", "y"],
      ["A", "z"],
    ],
    settings: { x: "name", series: "other", stack: "stacked" },
    whole: false,
  },
  area: {
    columns: [{ name: "day", baseType: "date" }, text("other")],
    places: [
      [DAY, "x"],
      [DAY, "y"],
      [DAY, "z"],
    ],
    settings: { x: "day", series: "other", stack: "stacked" },
    whole: false,
  },
};

/** Amounts of rows, as doubles and as the digits a data source gives, by what is hard about them. */
const AMOUNTS: Record<string, { values: (number | string)[]; base?: "float" }> = {
  "in separate groups": { values: [LARGEST, 2, 1] },
  "with one taken away": { values: [LARGEST, 2, -2] },
  "of digits": { values: ["9007199254740993", "2", "9007199254740995"] },
  "of a power of two alone": { values: [2 ** 60], base: "float" },
  "of halves of one": { values: [2 ** 59, 2 ** 59, 2 ** 60], base: "float" },
};

const written = (amount: bigint) => amount.toLocaleString("en-US");
/** The amounts of trillions a text says, each with whether it is said to be near: no share, and no end of a scale. */
const saidIn = (words: string) =>
  [
    ...words
      .replace(/\(of [-\d,]+ to [\d,]+\)|from [-\d,]+ at the center to [\d,]+ at the rim/g, "")
      .matchAll(/(≈?)-?(\d{1,3}(?:,\d{3}){4,})(?!\d|,\d|T|%)/g),
  ].map((match) => ({
    near: match[1] === "≈",
    number: match[2] ?? "",
  }));

for (const [type, { columns, places, settings, whole }] of Object.entries(SAID)) {
  for (const [what, { values, base }] of Object.entries(AMOUNTS)) {
    // A radar has three spokes; a tree, a flow and a network draw nothing below zero.
    if (type === "radar" && values.length < 3) continue;
    const drawnValues =
      type === "waterfall" || (!whole && type !== "network")
        ? values
        : values.filter((value) => !String(value).startsWith("-"));
    it(`${type} says one sum one way: amounts ${what}`, async () => {
      const result = makeResult(
        [
          ...columns,
          {
            ...amount,
            ...(base ? { baseType: base } : {}),
            ...(typeof values[0] === "string" ? { encoding: "string" as const } : {}),
          },
        ],
        values.map((value, row) => [...(places[row] ?? []), value]),
      );
      const { drawing, notices } = await draw(type, result, settings);
      const svg = render(drawing, result);
      const described = [...svg.matchAll(/<desc[^>]*>([^<]*)<\/desc>/g)]
        .map((one) => one[1])
        .join(" ");
      const labels = [...svg.matchAll(/<t(?:ext|span)[^>]*>([^<]*)</g)]
        .map((one) => one[1])
        .join("\n");
      const forms = {
        titles: titlesOf(svg).join("\n"),
        description: described,
        labels,
        notices: noticeTexts(notices).join(" "),
      };

      const digits = drawnValues.map((value) => BigInt(value));
      const total = digits.reduce((sum, value) => sum + value, 0n);
      const running = digits.map((_, row) =>
        digits.slice(0, row + 1).reduce((sum, value) => sum + value, 0n),
      );
      const first =
        (digits[0] ?? 0n) + (type === "sunburst" || type === "tree" ? (digits[1] ?? 0n) : 0n);
      const truths = new Set(
        [...digits, first, total, ...(type === "waterfall" ? running : [])].map(written),
      );
      // One row's double that is written short on every form alike (a bar's, a cell's).
      const alone = whole
        ? []
        : digits.map((value) =>
            Number(value).toLocaleString("en-US", { maximumSignificantDigits: 16 }),
          );
      const wrong: string[] = [];
      const everywhere = Object.values(forms).join(" ");
      for (const [form, words] of Object.entries(forms)) {
        // A histogram's sentence writes its sums from doubles in no format of ours.
        const own =
          type === "histogram"
            ? words.replace(/amount [\d,]+/g, (one) => one.replace(" ", " ≈"))
            : words;
        for (const { near, number } of saidIn(own)) {
          const close = [...truths].filter((truth) => {
            const off = BigInt(truth.replaceAll(",", "")) - BigInt(number.replaceAll(",", ""));
            return off < 2048n && off > -2048n;
          });
          if (near ? close.some((truth) => everywhere.includes(truth)) : truths.has(number))
            continue;
          if (!near && alone.includes(number)) continue;
          wrong.push(`${form}: ${near ? "≈" : ""}${number} of ${[...truths].join(" ")}`);
        }
      }
      expect(wrong).toEqual([]);
      if (whole) expect(forms.description).toContain(written(total));
      const singles = new Set(
        saidIn(everywhere).flatMap(({ near, number }) => (near ? [] : [number])),
      );
      if (!whole && values.length === 1) expect([...singles]).toHaveLength(1);
    });
  }
}

it("warns of no whole that reads as its digits though doubles add up past it", async () => {
  // 0.1 + 0.2 + 0.3 is 0.6000000000000001 in doubles, written 0.6.
  const cents = makeResult(
    [text("name"), { ...amount, baseType: "decimal", encoding: "string" }],
    [
      ["A", "0.1"],
      ["B", "0.2"],
      ["C", "0.3"],
    ],
  );
  for (const type of ["pie", "treemap", "waterfall"]) {
    const { drawing, notices } = await draw(type, cents);
    expect(noticeTexts(notices)).toEqual([]);
    expect(render(drawing, cents)).not.toContain("≈");
  }
});
