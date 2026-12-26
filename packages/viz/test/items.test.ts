import { describe, expect, it } from "vitest";
import { drawWith, resultStats } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { reported } from "./omissions.ts";
import { SIZE } from "./read.ts";

/**
 * Herceg lists the items a static render drew, with their keys, series,
 * rows, and boxes (`report: "items"`), and names the marks it cannot list
 * and why (`unlisted`). The suite holds every listed item to its own
 * working-out and clicks through it (`clicks.ts`); it reads a mark its own
 * way only where Herceg names it unlisted. This records, by
 * visualization, the reasons Herceg gives over the fixtures, with no
 * settings: a mark Herceg comes to list fails here until its entry goes.
 */
export const UNLISTED: Readonly<Record<string, readonly string[]>> = {
  // Bars too many for the width, drawn in columns of pixels.
  bar: ["bar: crowded-bars"],
  row: ["bar: crowded-bars"],
  candlestick: ["candlestick: unsupported-mark"],
  change: ["segment: unsupported-mark"],
  gauge: ["gauge: unsupported-mark"],
  radar: ["radar: unsupported-mark"],
  timeline: ["custom: unsupported-mark"],
  // Its branches, which are no items: nothing reads or clicks them.
  tree: ["segment: unsupported-mark"],
  violin: ["violin: unsupported-mark"],
};

describe("Herceg's list of the items a chart drew", () => {
  it("leaves unlisted only the marks recorded, for the reasons recorded", async () => {
    const found = new Map<string, Set<string>>();
    let refused = 0;
    for (const definition of registry.list()) {
      const implementation = await definition.load();
      for (const { result } of [...fixtureResults(), ...crossBases()]) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        let drawn: ReturnType<typeof drawWith>;
        try {
          drawn = drawWith(implementation, definition.id, result, {}, staticContext(), stats);
        } catch {
          continue;
        }
        if (drawn.drawing.kind !== "chart") continue;
        const { listed } = reported(drawn.drawing, SIZE);
        if (listed === undefined) {
          refused++;
          continue;
        }
        for (const entry of listed.unlisted) {
          const own = found.get(definition.id) ?? new Set<string>();
          own.add(`${entry.type}: ${entry.reason}`);
          found.set(definition.id, own);
        }
      }
    }
    const record = Object.fromEntries(
      [...found]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, reasons]) => [id, [...reasons].sort()]),
    );
    expect(record).toEqual(UNLISTED);
    expect(refused).toBe(0);
  }, 60_000);
});
