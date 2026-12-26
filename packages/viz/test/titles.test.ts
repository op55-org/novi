import { describe, expect, it } from "vitest";
import { drawingToSVG, drawsAsImage } from "../src/index.ts";
import { draw, registry, staticContext } from "./helpers.ts";

/**
 * A chart written as SVG (an export, a picture) carries each item's
 * tooltip as a title, which viewers show under the pointer. The built-in
 * visualizations Herceg writes none for, and why.
 */
const UNTITLED: Readonly<Record<string, string>> = {
  timeline:
    "It draws its bars itself (Herceg's `custom`), and Herceg refuses titles for a chart that holds such a mark.",
};

describe("a chart written as SVG", () => {
  it("carries its tooltips as titles, but for the charts named", async () => {
    const titled: Record<string, boolean> = {};
    for (const definition of registry.list()) {
      const example = await definition.example?.();
      if (example === undefined) continue;
      const drawn = await draw(definition.id, example.result, example.settings ?? {});
      if (drawn.drawing.kind !== "chart" || !drawsAsImage(drawn.drawing)) continue;
      const svg = drawingToSVG(drawn, example.result, staticContext());
      titled[definition.id] = svg.includes("<title>");
    }
    const untitled = Object.entries(titled).flatMap(([id, has]) => (has ? [] : [id]));
    expect(untitled).toEqual(Object.keys(UNTITLED));
  });
});
