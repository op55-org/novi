import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { drawWith, resultStats } from "../src/index.ts";
import { registry, render, staticContext } from "./helpers.ts";

/**
 * What a visualization says it fits, it draws: over every result of the
 * fixtures, each visualization that fits draws without an error, Herceg
 * accepting what it is given, and the automatic choice always draws.
 */

/** Every fixture that makes a result from nothing. */
export function fixtureResults(): { name: string; result: ResultSet }[] {
  const helpers = new Set<string>(["makeResult", "random", "periods"]);
  return Object.entries(fixtures).flatMap(([name, make]) =>
    typeof make === "function" && make.length === 0 && !helpers.has(name)
      ? [{ name, result: (make as () => ResultSet)() }]
      : [],
  );
}

describe("what a visualization says it fits, it draws", () => {
  const results = fixtureResults();

  it("has fixtures to draw", () => {
    expect(results.length).toBeGreaterThan(20);
  });

  for (const definition of registry.list()) {
    it(`${definition.id} draws every fixture it fits`, async () => {
      const implementation = await definition.load();
      const failures: string[] = [];
      for (const { name, result } of results) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        try {
          const drawn = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
          render(drawn.drawing, result, drawn.settings);
        } catch (error) {
          failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      expect(failures).toEqual([]);
    });
  }

  it("draws every fixture as its automatic choice", async () => {
    const failures: string[] = [];
    for (const { name, result } of results) {
      const stats = resultStats(result);
      const type = registry.automatic(result.columns, stats) ?? "";
      try {
        const drawn = drawWith(await registry.load(type), type, result, {}, staticContext(), stats);
        render(drawn.drawing, result, drawn.settings);
      } catch (error) {
        failures.push(
          `${name} as ${type}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });
});
