import { describe, expect, it } from "vitest";
import { drawWith, resultStats, type StoredSettings } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { KNOWN_SMALL, SMALL, type SmallFault, smallFaults, takesSeries } from "./sizes.ts";

/**
 * Every visualization that takes series, drawn at a phone's width and in
 * the smallest card (`sizes.ts`), over every fixture and base of the cross
 * it fits, with no settings and with each of its own variations.
 */
describe("every visualization that takes series, drawn small", () => {
  for (const definition of registry.list()) {
    it(`${definition.id} names every series, draws within its plot, and writes no word over another`, async () => {
      const implementation = await definition.load();
      if (!takesSeries(implementation.panel)) return;
      const failures: string[] = [];
      const own = KNOWN_SMALL.filter((entry) => entry.visualizations.includes(definition.id));
      const shown = new Set<SmallFault>();
      let drawnSmall = 0;
      for (const { name, result } of [...fixtureResults(), ...crossBases()]) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        const tried: StoredSettings[] = [
          {},
          ...(implementation.variations?.(result.columns, stats) ?? []),
        ];
        for (const settings of tried) {
          for (const size of SMALL) {
            const context = { ...staticContext(), width: size.width, height: size.height };
            let drawn: ReturnType<typeof drawWith>;
            try {
              drawn = drawWith(implementation, definition.id, result, settings, context, stats);
            } catch {
              // What it refuses, the suite holds at its own size.
              continue;
            }
            if (drawn.drawing.kind !== "chart") continue;
            drawnSmall++;
            const label = `${name}${Object.keys(settings).length > 0 ? ` ${JSON.stringify(settings)}` : ""} on ${size.name}`;
            for (const fault of smallFaults(definition.id, drawn.drawing, result, settings, size)) {
              const entry = own.find((one) => one.fault.test(fault));
              if (entry === undefined) failures.push(`${label}: ${fault}`);
              else shown.add(entry);
            }
          }
        }
      }
      expect(failures).toEqual([]);
      expect(drawnSmall, "drawn small over no result").toBeGreaterThan(0);
      expect(
        own.filter((entry) => !shown.has(entry)).map((entry) => entry.name),
        "known faults no drawing shows",
      ).toEqual([]);
    }, 300_000);
  }

  // Each known fault, under its name and why it is left.
  for (const entry of KNOWN_SMALL) it.skip(`${entry.name} (${entry.reason})`, () => {});
});
