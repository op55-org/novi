import { fileURLToPath } from "node:url";
import { NoviError, REPORT_LIMITS } from "@novi/core";
import {
  builtinVisualizations,
  checkPicture,
  createVisualizationRegistry,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
  gridModelOptions,
  noticeTexts,
  pivotModelOptions,
  toHercegTable,
  upgradeSettings,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";

import type { Answer, PictureRequest } from "./pictures.ts";

const fontFiles = ["latin", "latin-ext"].map((part) =>
  fileURLToPath(
    new URL(`../../fonts/atkinson-hyperlegible-next-${part}-wght-normal.ttf`, import.meta.url),
  ),
);

const registry = createVisualizationRegistry(builtinVisualizations());
const font = "Atkinson Hyperlegible Next";

/** Only a checked, bounded static drawing may reach the native rasterizer. */
export function rasterize(svg: string) {
  checkPicture(svg);
  if (Buffer.byteLength(svg) > 8 * 1024 * 1024) throw new Error("Drawing too large.");
  const image = new Resvg(svg, {
    font: { fontFiles, loadSystemFonts: false, defaultFontFamily: font, sansSerifFamily: font },
    fitTo: { mode: "zoom", value: 4 },
    logLevel: "off",
  });
  if (image.width > 304 || image.height > 480) throw new Error("Drawing too large.");
  return image.render().asPng();
}

/** Build a drawing from a result that was authorized for this recipient. */
export async function draw({ title, result, choice, locale }: PictureRequest): Promise<Answer> {
  const context = {
    theme: "light" as const,
    locale,
    width: 304,
    height: 360,
    timeZone: result.timeZone,
    mode: "static" as const,
  };
  const drawn = await drawVisualization(registry, result, choice, context);
  const { drawing, type } = drawn;
  if (drawsAsPicture(drawing)) {
    const impl = await registry.load(type);
    const picture = drawPicture(
      impl,
      type,
      result,
      upgradeSettings(impl, choice.settings, choice.version),
      { ...context, title, separateNotes: true },
      drawn.stats,
    );
    return {
      kind: "picture",
      title,
      content: rasterize(picture.svg),
      description: picture.description,
      summary:
        drawing.kind === "tile" ? "" : `${result.rowCount} rows. Open in Novi to see the chart.`,
    };
  }
  if (drawing.kind !== "grid" && drawing.kind !== "pivot")
    throw new NoviError("unsupported", "Open in Novi to see this visualization.");
  const table = toHercegTable(result);
  const model =
    drawing.kind === "grid"
      ? createGridModel(gridModelOptions(drawing, table))
      : createPivotGridModel(pivotModelOptions(drawing, table));
  try {
    const lines = [model.columnLayout.map((c) => c.title)];
    const shown = Math.min(model.rowCount, REPORT_LIMITS.tableRows);
    let bytes = 0;
    for (let row = 0; row < shown; row++) {
      const line = model.columnLayout.map((_, i) => model.cellAt(row, i).text);
      for (const cell of line) bytes += Buffer.byteLength(cell);
      if (bytes > REPORT_LIMITS.messageBytes) return { kind: "omitted" };
      lines.push(line);
    }
    const notes = noticeTexts(drawn.notices);
    if (shown < model.rowCount) notes.unshift(`${model.rowCount - shown} more rows`);
    return { kind: "table", lines, align: model.columnLayout.map((c) => c.align), notes };
  } finally {
    model.dispose();
  }
}
