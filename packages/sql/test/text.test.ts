import type { Expr } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Engine, openEngines } from "./engines.ts";
import { tableQuery } from "./fixtures.ts";
import { everywhere, supports } from "./harness.ts";

/**
 * Functions that SQLite computes differently by itself (R6): case, matching
 * that ignores case, and variance. Each must give the same answer on every
 * engine.
 */

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

/** One value of `expr`, read on row 1 of `events`, the same on every engine. */
async function valueOn(expr: Expr) {
  const rows = await everywhere(engines, (engine) =>
    tableQuery(engine, "events", {
      custom: [{ name: "v", expr }],
      filters: [call("=", [col("id"), lit(1)])],
      fields: [{ type: "custom", name: "v" } as never],
    }),
  );
  return rows[0]?.[0];
}

/**
 * Letters added in Unicode 13 and later, and letters whose other case is one
 * of them: engines map them by the Unicode tables they were built with, so
 * they differ from engine to engine (PostgreSQL and DuckDB too).
 */
const RECENT = /[\u1c89\u1c8a\u2c2f\u2c5f\ua7c0-\ua7ff]/u;

/**
 * Every letter of the Basic Multilingual Plane that has another case, but
 * the recent ones. Symbols with a case, such as circled letters, are left out
 * too: PostgreSQL does not change them, DuckDB does.
 */
const CASED = (() => {
  const chars: string[] = [];
  for (let code = 0; code < 0x10000; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const char = String.fromCodePoint(code);
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    if (lower === char && upper === char) continue;
    if (!/\p{L}/u.test(char) || RECENT.test(char + lower + upper)) continue;
    chars.push(char);
  }
  return chars;
})();

describe("part of text", () => {
  it("counts a start before the first character as SQL does, and takes none for a length below none", async () => {
    // Row 1's label is "100% Off_Sale" and its count 4, so these starts and lengths are computed.
    const minusCount = (k: number) => call("-", [lit(k), col("count")]);
    const label = "100% Off_Sale";
    /** SQL's substring: the characters at positions start to start + length - 1 that exist. */
    const part = (start: number, length?: number) =>
      [...label]
        .filter(
          (_, index) => index + 1 >= start && (length === undefined || index + 1 < start + length),
        )
        .join("");
    const cases: [Expr, string][] = [
      [call("substring", [col("label"), minusCount(1), lit(6)]), part(-3, 6)],
      [call("substring", [col("label"), minusCount(1), lit(2)]), part(-3, 2)],
      [call("substring", [col("label"), minusCount(1)]), part(-3)],
      [call("substring", [col("label"), minusCount(4), lit(3)]), part(0, 3)],
      [call("substring", [col("label"), lit(2), minusCount(1)]), part(2, -3)],
      [call("substring", [col("label"), minusCount(9), minusCount(7)]), part(5, 3)],
      // Starts and lengths at the ends of a 32-bit whole number.
      [call("substring", [col("label"), minusCount(2147483651), lit(2)]), part(2147483647, 2)],
      [call("substring", [col("label"), minusCount(-2147483644), lit(5)]), part(-2147483648, 5)],
      [call("substring", [col("label"), lit(1), minusCount(2147483651)]), part(1, 2147483647)],
    ];
    expect(cases.map(([, expected]) => expected)).toEqual([
      "10",
      "",
      label,
      "10",
      "",
      " Of",
      "",
      "",
      label,
    ]);
    for (const [expr, expected] of cases) {
      expect(await valueOn(expr)).toBe(expected);
    }
  });
});

describe("case", () => {
  it("maps every cased character the same way on every engine", async () => {
    expect(CASED.length).toBeGreaterThan(2000);
    // In slices, to keep each statement's text small.
    for (let start = 0; start < CASED.length; start += 500) {
      const text = CASED.slice(start, start + 500).join(" ");
      const lower = await valueOn(call("lower", [lit(text)]));
      const upper = await valueOn(call("upper", [lit(text)]));
      expect(typeof lower).toBe("string");
      expect(typeof upper).toBe("string");
    }
  });

  it("maps one character to one, as PostgreSQL and DuckDB do", async () => {
    expect(await valueOn(call("upper", [lit("École ß ᾳ ﬀ ſ µ")]))).toBe("ÉCOLE ẞ ᾼ ﬀ S Μ");
    expect(await valueOn(call("lower", [lit("ÉCOLE ẞ İ ΣΑΣ ǅ")]))).toBe("école ß i σασ ǆ");
  });
});

describe("matching that ignores case", () => {
  it("folds case as Unicode's simple case folding does, on every engine", async () => {
    const cases: [string, string, boolean][] = [
      ["École", "é", true],
      ["ÉCOLE", "école", true],
      ["ſtraße", "S", true],
      ["ΣΑΣ", "ς", true],
      ["µ", "Μ", true],
      ["ǅ", "ǆ", true],
      ["ẞ", "ß", true],
      // Full folding would make ß two letters and İ an i with a dot; simple folding does not.
      ["STRASSE", "ß", false],
      ["İstanbul", "i", false],
      ["İstanbul", "İ", true],
    ];
    for (const [text, pattern, expected] of cases) {
      expect({
        text,
        pattern,
        contains: await valueOn(call("contains", [lit(text), lit(pattern)])),
      }).toEqual({
        text,
        pattern,
        contains: expected,
      });
    }
    expect(await valueOn(call("starts-with", [lit("École"), lit("éc")]))).toBe(true);
    expect(await valueOn(call("ends-with", [lit("ΣΑΣ"), lit("σ")]))).toBe(true);
    expect(await valueOn(call("contains", [lit("École"), lit("é")], { caseSensitive: true }))).toBe(
      false,
    );
  });
});

describe("variance", () => {
  it("does not cancel to nothing on values far from zero", async () => {
    const shifted = call("+", [col("amount"), lit(1_000_000_000)]);
    for (const fn of ["variance", "stddev"]) {
      const offering = engines.filter((engine) => supports(engine, fn));
      const rows = await everywhere(offering, (engine) =>
        tableQuery(engine, "events", { aggregations: [{ name: "v", expr: call(fn, [shifted]) }] }),
      );
      // Amounts 2.5, -2.5, 0, missing, 9: the sample variance is 73.25 / 3.
      const expected = fn === "variance" ? 73.25 / 3 : Math.sqrt(73.25 / 3);
      expect({ fn, value: rows[0]?.[0] }).toEqual({ fn, value: Number(expected.toPrecision(12)) });
    }
  });
});
