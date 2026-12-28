import type { Expr } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { describe, expect } from "vitest";
import { type CharTable, lowerTable, upperTable } from "../src/dialects/case.ts";
import { type Engine, forEachEngine, run, skipsLacking, tidy } from "./engines.ts";
import { tableQuery } from "./fixtures.ts";
import { compileFor, everywhere } from "./harness.ts";

/**
 * Functions that SQLite computes differently by itself (R6): case, matching
 * that ignores case, and variance. Each must give the same answer on every
 * engine.
 */

forEachEngine(({ engines, it }) => {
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
            (_, index) =>
              index + 1 >= start && (length === undefined || index + 1 < start + length),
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

  /** `lower` and `upper` of each character, as `engine` maps it. */
  async function caseOn(engine: Engine, chars: readonly string[]): Promise<[string, string][]> {
    const mapped: [string, string][] = [];
    // In slices, to keep each statement's text small.
    for (let start = 0; start < chars.length; start += 500) {
      const slice = chars.slice(start, start + 500);
      const text = slice.join(" ");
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
      const [lower, upper] = (tidy(rows)[0] ?? []).map((value) => String(value).split(" "));
      for (let index = 0; index < slice.length; index++) {
        mapped.push([lower?.[index] ?? "", upper?.[index] ?? ""]);
      }
    }
    return mapped;
  }

  describe("case", () => {
    it("maps every cased letter by the shared case tables, where the engine does", async (context) => {
      expect(CASED.length).toBeGreaterThan(2000);
      const lowers = lowerTable();
      const uppers = upperTable();
      for (const engine of engines) {
        const differs = engine.descriptor.differences.caseDiffers;
        if (differs !== undefined) {
          context.skip(differs.why);
          return;
        }
        const got = await caseOn(engine, CASED);
        expect({ engine: engine.name, mapped: got }).toEqual({
          engine: engine.name,
          mapped: CASED.map((char) => [mapped(char, lowers), mapped(char, uppers)]),
        });
      }
    });

    it("differs from the shared case tables in the letters the engine's descriptor lists, and in no others", async (context) => {
      const lowers = lowerTable();
      const uppers = upperTable();
      const chars = [...new Set([...lowers.from, ...uppers.from, ...lowers.to, ...uppers.to])].sort(
        (a, b) => (a.codePointAt(0) as number) - (b.codePointAt(0) as number),
      );
      for (const engine of engines) {
        const listed = engine.descriptor.differences.caseDiffers?.letters;
        if (listed === undefined) {
          context.skip("The engine maps case by the shared case tables");
          return;
        }
        const got = await caseOn(engine, chars);
        const differ = chars.filter((char, index) => {
          const [lower, upper] = got[index] as [string, string];
          return lower !== mapped(char, lowers) || upper !== mapped(char, uppers);
        });
        expect({ engine: engine.name, differ }).toEqual({
          engine: engine.name,
          differ: chars.filter((char) =>
            listed.test(char + mapped(char, lowers) + mapped(char, uppers)),
          ),
        });
      }
    });

    it("gives the documented examples of the differences", async () => {
      for (const engine of engines) {
        const listed = engine.descriptor.differences.caseDiffers?.letters;
        const keeps = (char: string) => listed?.test(char) === true;
        const ask = async (expr: Expr) => {
          const rows = await run(
            engine,
            compileFor(
              engine,
              tableQuery(engine.id, "events", {
                custom: [{ name: "v", expr }],
                filters: [call("=", [col("id"), lit(1)])],
                fields: [{ type: "custom", name: "v" } as never],
              }),
            ).request,
            [{ baseType: "unknown" }],
            { reportTimeZone: "UTC", sourceTimeZone: "UTC" },
          );
          return rows[0]?.[0];
        };
        const label = { engine: engine.name };
        const hooked = await ask(call("contains", [lit("Ɦ"), lit("ɦ")]));
        expect({ ...label, contains: Boolean(Number(hooked) || hooked === true) }).toEqual({
          ...label,
          contains: !keeps("Ɦ"),
        });
      }
    });

    it("leaves a character with no case as it is, whichever letters share a part of it", async () => {
      // U+1F400 and U+1D400 end in the half that Deseret's first capital ends in.
      const text = "🐀 𝐀 🐨 ×";
      expect(await valueOn(call("lower", [lit(text)]))).toBe(text);
      expect(await valueOn(call("upper", [lit(text)]))).toBe(text);
    });

    it("maps one character to one, never to several", async () => {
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
        // Ⱥ's lower case takes more bytes than it does: what follows it is kept.
        ["ȺB", "b", true],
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
      expect(
        await valueOn(call("contains", [lit("École"), lit("é")], { caseSensitive: true })),
      ).toBe(false);
    });
  });

  describe("variance", () => {
    it("does not cancel to nothing on values far from zero", async (context) => {
      const shifted = call("+", [col("amount"), lit(1_000_000_000)]);
      for (const fn of ["variance", "stddev"]) {
        const [engine] = engines;
        if (engine !== undefined && skipsLacking(context, engine, fn, "float")) return;
        const rows = await everywhere(engines, (engine) =>
          tableQuery(engine, "events", {
            aggregations: [{ name: "v", expr: call(fn, [shifted]) }],
          }),
        );
        // Amounts 2.5, -2.5, 0, missing, 9: the sample variance is 73.25 / 3.
        const expected = fn === "variance" ? 73.25 / 3 : Math.sqrt(73.25 / 3);
        expect({ fn, value: rows[0]?.[0] }).toEqual({
          fn,
          value: Number(expected.toPrecision(12)),
        });
      }
    });
  });
});
