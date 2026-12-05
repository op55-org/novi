import type { ResultSet } from "@novi/core";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import {
  builtinVisualizations,
  chartToSVG,
  createVisualizationRegistry,
  type Drawing,
  type Drawn,
  drawVisualization,
  gridModelOptions,
  pivotModelOptions,
  type StoredSettings,
  toHercegTable,
  type VizContext,
} from "../src/index.ts";

/** The context of an export: a fixed size, static colors. */
export function staticContext(mode: "light" | "dark" = "light"): VizContext {
  return {
    timeZone: "UTC",
    locale: "en-US",
    width: 640,
    height: 360,
    mode: "static",
    theme: mode,
  };
}

/** The context of the web app: the page's colors, whichever the reader chose. */
export function interactiveContext(): VizContext {
  return { ...staticContext(), mode: "interactive", theme: "auto" };
}

export const registry = createVisualizationRegistry(builtinVisualizations());

/** A result drawn as a visualization, with stored settings. */
export function draw(
  type: string,
  result: ResultSet,
  settings: StoredSettings = {},
  context: VizContext = staticContext(),
): Promise<Drawn> {
  return drawVisualization(registry, result, { type, settings }, context);
}

/**
 * What a drawing shows, made the way its surface makes it, so that anything
 * Herceg refuses throws: a chart's SVG, a grid's or pivot's cell texts, a
 * tile's text.
 */
export function render(drawing: Drawing, result: ResultSet): string {
  switch (drawing.kind) {
    case "chart":
      // The static renderer throws where Herceg refuses the options.
      return chartToSVG(drawing, { width: 640, height: 360 });
    case "grid":
    case "pivot": {
      const table = toHercegTable(result);
      const model =
        drawing.kind === "grid"
          ? createGridModel(gridModelOptions(drawing, table))
          : createPivotGridModel(pivotModelOptions(drawing, table));
      const lines: string[] = [model.columnLayout.map((column) => column.title).join(" | ")];
      for (let row = 0; row < model.rowCount; row++) {
        lines.push(model.columnLayout.map((_, index) => model.cellAt(row, index).text).join(" | "));
      }
      const totals = model.totalsRow;
      if (totals)
        lines.push(model.columnLayout.map((_, index) => totals.textAt(index)).join(" | "));
      return lines.join("\n");
    }
    case "tile":
      return `${drawing.tile.label}: ${drawing.tile.text}`;
  }
}
