import { fileURLToPath } from "node:url";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { expect, it } from "vitest";
import { answerPart } from "../src/subscriptions/message.ts";

const registry = createVisualizationRegistry(builtinVisualizations());
it.each(registry.list())(
  "writes the app's static picture or displayed rows for $id",
  async (definition) => {
    const example = await definition.example?.();
    if (!example) throw new Error(`Missing example for ${definition.id}`);
    const { title, result, settings = {} } = example;
    const choice = { type: definition.id, settings };
    const context = {
      title,
      theme: "light" as const,
      locale: "en-US",
      width: 640,
      height: 360,
      timeZone: result.timeZone,
      mode: "static" as const,
    };
    const { drawing } = await drawVisualization(registry, result, choice, context);
    const part = await answerPart(registry, title, result, choice);
    if (!drawsAsPicture(drawing)) {
      expect(part.html).toContain("<table");
      return;
    }
    const picture = drawPicture(
      await registry.load(definition.id),
      definition.id,
      result,
      settings,
      context,
    );
    const font = "Atkinson Hyperlegible Next";
    const fontFiles = ["latin", "latin-ext"].map((part) =>
      fileURLToPath(
        new URL(`../fonts/atkinson-hyperlegible-next-${part}-wght-normal.ttf`, import.meta.url),
      ),
    );
    const expected = new Resvg(picture.svg, {
      font: { loadSystemFonts: false, fontFiles, defaultFontFamily: font, sansSerifFamily: font },
    })
      .render()
      .asPng();
    expect(part.file?.content.equals(expected)).toBe(true);
    expect(part.text).toContain(picture.description);
    if (drawing.kind === "tile") expect(picture.description.length).toBeGreaterThan(0);
  },
);
