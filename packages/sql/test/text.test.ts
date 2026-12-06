import type { Expr } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CharTable, lowerTable, upperTable } from "../src/dialects/case.ts";
import { type Engine, openEngines, run, tidy } from "./engines.ts";
import { type EngineId, tableQuery } from "./fixtures.ts";
import { compileFor, everywhere, supports } from "./harness.ts";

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
 * Letters the case tables of an engine's collation leave as they are: MySQL
 * maps case by Unicode 9.0's tables and MariaDB by 5.2's (the newest each
 * has on every version Novi supports), so a letter Unicode gave a case
 * later, or whose other case is one, keeps its case there. Each list is
 * the letters whose simple mappings differ between that Unicode version
 * and Node's.
 */
const OLDER_TABLES: Partial<Record<EngineId, RegExp>> = {
  mariadb:
    /[\u019b\u025c\u0261\u0264-\u0266\u026a\u026c\u0282\u0287\u029d\u029e\u037f\u03f3\u0526-\u052f\u10c7\u10cd\u10d0-\u10fa\u10fd-\u10ff\u13a0-\u13f5\u13f8-\u13fd\u1c80-\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1d8e\u2c2f\u2c5f\u2cf2\u2cf3\u2d27\u2d2d\ua660\ua661\ua698-\ua69b\ua78d\ua790-\ua794\ua796-\ua7ae\ua7b0-\ua7dc\ua7f5\ua7f6\uab53\uab70-\uabbf]/u,
  mysql:
    /[\u019b\u0264\u0282\u10d0-\u10fa\u10fd-\u10ff\u1c89\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1d8e\u2c2f\u2c5f\ua794\ua7b8-\ua7dc\ua7f5\ua7f6]/u,
};

const mappings = new Map<CharTable, Map<string, string>>();

/** Text with each character replaced as a shared case table (`case.ts`) says. */
function mapped(text: string, table: CharTable): string {
  let to = mappings.get(table);
  if (to === undefined) {
    const targets = [...table.to];
    to = new Map([...table.from].map((char, index) => [char, targets[index] as string]));
    mappings.set(table, to);
  }
  return [...text].map((char) => to.get(char) ?? char).join("");
}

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
  it("maps every cased character by the shared case tables on every engine", async () => {
    expect(CASED.length).toBeGreaterThan(2000);
    const lowers = lowerTable();
    const uppers = upperTable();
    for (const engine of engines) {
      const older = OLDER_TABLES[engine.id];
      const letters = CASED.filter((char) => {
        const all = char + mapped(char, lowers) + mapped(char, uppers);
        return older === undefined || !older.test(all);
      });
      // In slices, to keep each statement's text small.
      for (let start = 0; start < letters.length; start += 500) {
        const text = letters.slice(start, start + 500).join(" ");
        const query = tableQuery(engine.id, "events", {
          custom: [
            { name: "lower", expr: call("lower", [lit(text)]) },
            { name: "upper", expr: call("upper", [lit(text)]) },
          ],
          filters: [call("=", [col("id"), lit(1)])],
          fields: [
            { type: "custom", name: "lower" } as never,
            { type: "custom", name: "upper" } as never,
          ],
        });
        const compiled = compileFor(engine, query);
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        expect({ engine: engine.id, rows: tidy(rows) }).toEqual({
          engine: engine.id,
          rows: [[mapped(text, lowers), mapped(text, uppers)]],
        });
      }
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
