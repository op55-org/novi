import { describe, expect, it } from "vitest";
import { chartToSVG, drawWith, resultStats } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { fixtureResults, registry, staticContext } from "./helpers.ts";
import { legendRoom, tooLarge } from "./sizes.ts";

/**
 * A chart of several series names them: in a card on a phone and in the
 * smallest card its legend stays, above or below the plot, its names
 * wrapped or shortened, unless a legend would take more than a third of
 * the drawing's height (the suite draws one to see); expanded on a phone,
 * always. Charts that name their parts in place are named here with how
 * they do.
 */

/**
 * A card on a phone (its width less the page's gutters), the smallest
 * dashboard card's drawing, and a card expanded on a phone.
 */
const SIZES = [
  { name: "a phone", width: 343, height: 260, always: false },
  { name: "the smallest card", width: 240, height: 160, always: false },
  { name: "a card expanded on a phone", width: 358, height: 540, always: true },
] as const;

/** Visualizations whose parts are named where they are drawn, not in a legend. */
const NAMED_IN_PLACE: Readonly<Record<string, string>> = {
  funnel: "Each step's name stands beside its bar.",
  treemap: "Each group's name is written in its rectangle where it fits.",
  sunburst: "Each group's name is written in its ring where it fits.",
  sankey: "Each node's name stands beside it.",
};

/** Whether a legend's entry names a series: its name, or the start of it cut short with "…". */
const names = (entry: string, label: string) =>
  entry === label || (entry.endsWith("…") && label.startsWith(entry.slice(0, -1)));

describe("a chart of several series, small", () => {
  for (const definition of registry.list()) {
    it(`${definition.id} names each of its series at a phone's width and in the smallest card`, async () => {
      const implementation = await definition.load();
      const faults: string[] = [];
      let checked = 0;
      for (const { name, result } of fixtureResults()) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        for (const size of SIZES) {
          const context = { ...staticContext(), width: size.width, height: size.height };
          let drawn: ReturnType<typeof drawWith>;
          try {
            drawn = drawWith(implementation, definition.id, result, {}, context, stats);
          } catch {
            // What it refuses, the suite holds.
            continue;
          }
          const { drawing } = drawn;
          if (drawing.kind !== "chart" || drawing.series.length < 2) continue;
          if (NAMED_IN_PLACE[definition.id] !== undefined) continue;
          checked++;
          const read = readDrawing(chartToSVG(drawing, size));
          // A scale's legend draws its swatches as paths, which the reading does not take for swatches: its names are read as texts outside the plot.
          const entries = [...read.legend, ...read.labels].map((entry) => entry.text);
          const unnamed = drawing.series.filter(
            (series) => !entries.some((entry) => names(entry, series.label)),
          );
          if (unnamed.length > 0 && (size.always || !tooLarge(legendRoom(drawing, size)))) {
            faults.push(
              `${name} on ${size.name}: ${unnamed.map((series) => series.label).join(", ")} unnamed`,
            );
          }
        }
      }
      expect(faults).toEqual([]);
      if (checked === 0) expect(definition.id).toBeTypeOf("string");
    });
  }
});
