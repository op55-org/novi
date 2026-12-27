import { describe, expect, it } from "vitest";
import { binOf, digitsOf, writeDigits as exactly, numberOf, quartilesOf } from "../src/exact.ts";
import { type ColumnSpec, makeResult, random } from "../src/fixtures.ts";
import { draw, render, staticContext } from "./helpers.ts";
import { writeDigits } from "./numbers.ts";
import { drawingFaults } from "./read.ts";

const amount: ColumnSpec = {
  name: "amount",
  baseType: "decimal",
  encoding: "string",
  kind: "aggregation",
  additive: true,
};
const at: ColumnSpec = { name: "at", baseType: "date", unit: "day" };
const tiny = "0.12345678901234567890123456789";
describe("the column's number format on exact digits", () => {
  for (const [format, want] of [
    [{ number: ".4f" }, "0.1235"],
    [{ number: ".2f", prefix: "$" }, "$0.12"],
    [{ number: "+.3%", suffix: " p" }, "+12.346% p"],
    [{ number: ",.2~f", prefix: "USD " }, "USD 0.12"],
    [{ number: ".4e" }, "1.2346e-1"],
    [{ number: ".3g" }, "0.123"],
    [{ duration: "second" }, tiny],
    [{ si: "B" }, tiny],
    [{ binary: "B" }, tiny],
  ] as const) {
    it(JSON.stringify(format), async () => {
      const result = makeResult([{ ...amount, display: { format } }], [[tiny], ["2"]]);
      const { drawing } = await draw("table", result);
      expect(render(drawing, result).split("\n")[1]).toBe(want);
      expect(writeDigits(tiny, format)).toBe(want);
    });
  }
  for (const [value, pattern, want] of [
    ["9876543210987654321", ".3g", "9.88e+18"],
    ["9876543210987654321", ".4s", "9.877E"],
    ["9999999999999999999999999.999999", ".3s", "10.0Y"],
    ["0.00000099999999999999999999999", ".3~g", "0.000001"],
    ["0.12345678901234567890123456789", ",", "0.123456789012"],
    ["-0.0000000000000000000000000123", "(.2f", "0.00"],
    ["-9007199254740993.5000000000000000001", ",d", "-9,007,199,254,740,994"],
  ] as const) {
    it(`writes ${value} with the pattern ${pattern}`, async () => {
      const format = { number: pattern };
      const result = makeResult([{ ...amount, display: { format } }], [[value]]);
      const { drawing } = await draw("table", result);
      expect(render(drawing, result).split("\n")[1]).toBe(want);
      expect(writeDigits(value, format)).toBe(want);
    });
  }
  // A sum past every double, which Intl reads as infinite in text: no column holds one.
  const nines = "9".repeat(309);
  for (const [pattern, want] of [
    [".0%", `-${nines}25%`],
    ["d", `-${nines}`],
    [".3s", `-10${"0".repeat(284)}Y`],
    [".3e", "-1.000e+309"],
  ] as const) {
    it(`writes a sum past every double with the pattern ${pattern}`, () => {
      expect(exactly(`-${nines}.25`, { number: pattern }, "en-US")).toBe(want);
    });
  }
  it("puts a grouped number's affixes inside its sign", async () => {
    const format = { number: "(,.2f", prefix: "$", suffix: " ea" };
    const result = makeResult([{ ...amount, display: { format } }], [["-9007199254740993.345"]]);
    expect(render((await draw("table", result)).drawing, result)).toContain(
      "($9,007,199,254,740,993.35 ea)",
    );
  });
});
describe("two values beside a change", () => {
  for (const width of [240, 358, 640, 960]) {
    for (const format of [
      { duration: "second" },
      { number: ".0f", prefix: "$" },
      { binary: "B" },
      { si: "B" },
    ] as readonly Record<string, string>[]) {
      for (const [before, after] of [
        [1.0001, 1.0002],
        [999999, 1000000],
      ] as const) {
        it(`${before} and ${after} at ${width} in ${JSON.stringify(format)}`, async () => {
          const result = makeResult(
            [at, { ...amount, encoding: "f64", display: { format } }],
            [
              [0, before],
              [86400000, after],
            ],
          );
          const { drawing } = await draw("trend", result, {}, { ...staticContext(), width });
          if (drawing.kind !== "tile" || drawing.tile.type !== "trend") throw new Error("no trend");
          const { text, previousText } = drawing.tile;
          expect(text).not.toEqual(previousText);
          if ("number" in format) expect(text).toContain("$");
          if ("duration" in format) {
            expect(text).toMatch(/s/);
            expect(drawingFaults(drawing, result)).toEqual([]);
          }
        });
      }
    }
  }
});

it("writes both durations in full when finer units still read alike", async () => {
  const result = makeResult(
    [at, { ...amount, encoding: "f64", display: { format: { duration: "second" } } }],
    [
      [0, 1e-26],
      [86400000, 2e-26],
    ],
  );
  const { drawing } = await draw("trend", result);
  if (drawing.kind !== "tile" || drawing.tile.type !== "trend") throw new Error("no trend");
  expect(drawing.tile.text).not.toEqual(drawing.tile.previousText);
});

describe("bins of digits", () => {
  const bin = (value: string | number, width: number, origin = 0) =>
    binOf(value, { width, origin });

  it("are cut exactly, whatever a double holds of them", () => {
    expect(bin("9007199254740999", 10)).toEqual({
      from: "9007199254740990",
      to: "9007199254741000",
    });
    expect(bin("9007199254740993", 1)).toEqual({
      from: "9007199254740993",
      to: "9007199254740994",
    });
    expect(bin("-0.31", 0.1)).toEqual({ from: "-0.4", to: "-0.3" });
    expect(bin("7", 5, 1)).toEqual({ from: "6", to: "11" });
    expect(() => bin("x", 1)).toThrow(RangeError);
  });

  it("of doubles are the query's own", () => {
    expect(bin(0.6, 0.1)).toEqual({ from: "0.6", to: "0.7" });
    expect(bin(0.1 + 0.2, 0.1)).toEqual({ from: "0.3", to: "0.4" });
    expect(() => bin(Number.MAX_VALUE, 1e307)).toThrow(RangeError);
  });

  it("have edges that travel as numbers where doubles hold them, else as digits", () => {
    const texts = ["12", "0.1", "9007199254740994", "9007199254740993", "0.10000000000000000001"];
    expect(texts.map(numberOf)).toEqual([
      12,
      0.1,
      9007199254740994,
      "9007199254740993",
      "0.10000000000000000001",
    ]);
  });
});

describe("quartiles of digits", () => {
  it("are the values a quarter, half, and three quarters of the way, to the last digit", () => {
    const quartiles = (...sorted: string[]) =>
      quartilesOf(sorted.length, (rank) => sorted[rank] ?? "none");
    expect(quartiles("7")).toEqual(["7", "7", "7"]);
    expect(quartiles("44", "60")).toEqual(["48", "52", "56"]);
    expect(quartiles("1", "2", "3", "4")).toEqual(["1.75", "2.5", "3.25"]);
    expect(quartiles("9007199254740992", "9007199254740993")).toEqual([
      "9007199254740992.25",
      "9007199254740992.5",
      "9007199254740992.75",
    ]);
    expect(quartiles("-0.1", "0.2", "0.25")).toEqual(["0.05", "0.2", "0.225"]);
  });

  it("are a double's own quartiles where doubles hold them", () => {
    const next = random(5);
    for (const count of [5, 12, 101]) {
      const values = Array.from({ length: count }, () => Math.round(next() * 1e6) / 100);
      values.sort((a, b) => a - b);
      const at = (share: number) => {
        const place = (count - 1) * share;
        const below = values[Math.floor(place)] ?? 0;
        return below + (place % 1) * ((values[Math.ceil(place)] ?? 0) - below);
      };
      const found = quartilesOf(count, (rank) => digitsOf(values[rank]) ?? "none");
      [0.25, 0.5, 0.75].forEach((share, index) => {
        expect(Number(found[index])).toBeCloseTo(at(share), 8);
      });
    }
  });
});
