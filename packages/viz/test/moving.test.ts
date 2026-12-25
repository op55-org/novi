import type { ChartConfig } from "herceg";
import { describe, expect, it } from "vitest";
import { drawWith, resultStats } from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { fixtureResults, registry, withResources } from "./helpers.ts";

type Interaction = NonNullable<ChartConfig["interaction"]>;

/** Whether a drag along both axes is the chart's: its view moves, its nodes do, or it draws a box. */
const takesDrags = ({ zoom, pan, drag, brush }: Interaction): boolean =>
  !!zoom || !!pan || !!drag || (brush !== undefined && brush !== "x");

/** What a finger's drag does: the first binding that hears one, as Herceg tries them in order. */
function fingerDrag({ bindings = [] }: Interaction): string | undefined {
  const own = bindings.find(
    ({ gesture }) =>
      gesture.type === "drag" &&
      (gesture.pointer === undefined || gesture.pointer === "touch") &&
      !gesture.button &&
      !gesture.modifiers?.length,
  );
  return own?.action.type;
}

/**
 * On a phone a chart is as wide as the page: one that takes a finger's drag
 * for its own view holds the page still. A brush along x is no such chart:
 * Herceg leaves the page its scroll up and down.
 */
describe("a chart whose view moves", () => {
  it("leaves a finger's drag to the page, whatever the chart", async () => {
    const moving = new Set<string>();
    const holding = new Set<string>();
    for (const definition of registry.list()) {
      const implementation = await definition.load();
      for (const { result } of [...fixtureResults(), ...crossBases()]) {
        const stats = resultStats(result);
        if (!definition.suitability(result.columns, stats).fits) continue;
        let drawn: ReturnType<typeof drawWith>;
        try {
          drawn = drawWith(implementation, definition.id, result, {}, withResources, stats);
        } catch {
          continue;
        }
        if (drawn.drawing.kind !== "chart") continue;
        const { interaction, panels } = drawn.drawing.options;
        for (const own of [interaction, ...(panels?.declared ?? []).map((p) => p.interaction)]) {
          if (own === undefined || !takesDrags(own)) continue;
          moving.add(definition.id);
          if (fingerDrag(own) !== "pageScroll") holding.add(definition.id);
        }
      }
    }
    // The street map is one, so the rule is not kept by there being none.
    expect([...moving]).toContain("map");
    expect([...holding]).toEqual([]);
  });
});
