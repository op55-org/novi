import { describe, expect, it } from "vitest";
import { plainDecimal } from "../src/index.ts";

describe("a number in plain decimal notation", () => {
  it("has every digit it was written with, and no exponent", () => {
    const cases: [string, string | undefined][] = [
      ["-12.500e1", "-125"],
      ["0012.0100", "12.01"],
      ["1e-7", "0.0000001"],
      ["1E+3", "1000"],
      [" +.5 ", "0.5"],
      ["-0.0", "0"],
      [String(1e300), `1${"0".repeat(300)}`],
      [String(Number.MIN_VALUE), `0.${"0".repeat(323)}5`],
      ["e5", undefined],
      [".", undefined],
      ["1e999", undefined],
      ["NaN", undefined],
    ];
    for (const [written, plain] of cases) expect(plainDecimal(written), written).toBe(plain);
  });
});
