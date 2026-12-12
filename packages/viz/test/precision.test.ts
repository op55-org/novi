import { describe, expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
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
