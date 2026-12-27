import type { ResultSet } from "@novi/core";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import * as fixtures from "../src/fixtures.ts";
import {
  builtinVisualizations,
  type ChartClick,
  chartToSVG,
  createVisualizationRegistry,
  type Drawing,
  type Drawn,
  drawingColors,
  drawVisualization,
  gridModelOptions,
  type HercegTable,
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

/** An interactive drawing with the instance resources its controls can require. */
export const withResources: VizContext = {
  ...interactiveContext(),
  baseMap: {
    version: 1,
    tiles: "https://tiles.example/{z}/{x}/{y}",
    attribution: { text: "Example", url: "https://example.org" },
  },
};

export const registry = createVisualizationRegistry(builtinVisualizations());

/** The drawing as the kind the test expects, failing it for any other. */
function drawnAs<K extends Drawing["kind"]>(kind: K) {
  return (drawing: Drawing): Extract<Drawing, { kind: K }> => {
    if (drawing.kind !== kind) throw new Error(`drew a ${drawing.kind}, not a ${kind}`);
    return drawing as Extract<Drawing, { kind: K }>;
  };
}
export const chartOf = drawnAs("chart");
export const gridOf = drawnAs("grid");
export const pivotOf = drawnAs("pivot");

/** Every fixture that makes a result from nothing, by its name. */
export function fixtureResults(): { name: string; result: ResultSet }[] {
  const helpers = new Set<string>(["makeResult", "random", "periods"]);
  return Object.entries(fixtures).flatMap(([name, make]) =>
    typeof make === "function" && make.length === 0 && !helpers.has(name)
      ? [{ name, result: (make as () => ResultSet)() }]
      : [],
  );
}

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
 * tile's text, a self-drawn visualization's SVG (drawn with `settings`, the
 * resolved ones) where its renderer writes one.
 */
export function render(drawing: Drawing, result: ResultSet, settings?: unknown): string {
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
    case "element":
      return (
        drawing.renderer.toSVG?.({
          result,
          settings,
          width: 640,
          height: 360,
          colors: drawingColors("light"),
          timeZone: result.timeZone,
          locale: "en-US",
        }) ?? "a self-drawn visualization"
      );
  }
}

/** The row of a mark's table where each field has the value given. */
export function rowWhere(table: HercegTable, values: Record<string, string | number>): number {
  for (let row = 0; row < table.length; row++) {
    if (Object.entries(values).every(([field, value]) => table.value(field, row) === value)) {
      return row;
    }
  }
  throw new Error(`no row with ${JSON.stringify(values)}`);
}

type Group =
  | { field: string; value: unknown; time?: boolean }
  | { field: string; from: number; to: number };

/**
 * A click on an item, shaped as Herceg reports it (`guide/interaction.md`,
 * "What a clicked item stands for"): the mark, the row where the item is
 * one, its provenance's groups, and its rows.
 */
export function itemClick(
  table: HercegTable,
  item: {
    markId: string;
    key?: string;
    row?: number;
    series?: string;
    groups: Group[];
    positions?: number[];
  },
): ChartClick {
  const target = {
    kind: "item",
    mark: 0,
    markId: item.markId,
    item: item.key ?? `${item.markId}:${item.row ?? "aggregate"}`,
    series: item.series,
    row: item.row,
    panel: 0,
    box: { x: 0, y: 0, width: 10, height: 10 },
    provenance: { groups: item.groups, condition: null },
    rows: () => ({
      table,
      positions: item.positions ?? (item.row === undefined ? [] : [item.row]),
    }),
  };
  return { target };
}
