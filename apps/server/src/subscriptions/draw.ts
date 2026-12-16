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
  TABLE_VISUALIZATION,
  toHercegTable,
  upgradeSettings,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import { canDraw, coveredText, fontCoverage, fontFiles } from "./fonts.ts";
import type { Answer, PictureRequest } from "./pictures.ts";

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
export async function draw(
  { title, result, choice, locale }: PictureRequest,
  coverage = fontCoverage(),
): Promise<Answer> {
  const context = {
    theme: "light" as const,
    locale,
    width: 304,
    height: 360,
    timeZone: result.timeZone,
    mode: "static" as const,
  };
  const drawn = await drawVisualization(registry, result, choice, context);
  const { type } = drawn;
  let { drawing } = drawn;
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
    const labelsFit = result.data.every((data) =>
      (Array.isArray(data) ? data : data.dictionary).every(
        (value) => typeof value !== "string" || coveredText(coverage, value),
      ),
    );
    if (labelsFit && canDraw(coverage, picture.svg))
      return {
        kind: "picture",
        title,
        content: rasterize(picture.svg),
        description: picture.description,
        summary:
          drawing.kind === "tile" ? "" : `${result.rowCount} rows. Open in Novi to see the chart.`,
      };
    drawing = (
      await drawVisualization(
        registry,
        result,
        { type: TABLE_VISUALIZATION, settings: {} },
        context,
      )
    ).drawing;
  }
  if (drawing.kind !== "grid" && drawing.kind !== "pivot")
    throw new NoviError("unsupported", "Open in Novi to see this visualization.");
  const table = toHercegTable(result);
  const model =
    drawing.kind === "grid"
      ? createGridModel(gridModelOptions(drawing, table))
      : createPivotGridModel(pivotModelOptions(drawing, table));
  try {
    const notes = noticeTexts(drawn.notices);
    const layout = model.columnLayout;
    const pivot = drawing.kind === "pivot" ? drawing : null;
    // Keep whole groups and the pivot's totals, even in a column excerpt.
    const measures = pivot?.measures.length ?? 1;
    const limit = pivot ? 1 + Math.max(1, Math.floor(10 / measures)) * measures : 3;
    const columns = layout.slice(0, Math.min(limit, 11)).map((_, i) => i);
    if (layout.length > columns.length) {
      if (pivot?.totals && measures <= 10) {
        columns.splice(
          -measures,
          measures,
          ...layout.slice(-measures).map((_, i) => layout.length - measures + i),
        );
      }
      notes.unshift("Only some columns are shown. Open in Novi for the whole table.");
    }
    const shown = Math.min(model.rowCount, REPORT_LIMITS.tableRows);
    if (shown < model.rowCount)
      notes.unshift(`${model.rowCount - shown} more rows. Open in Novi for the whole table.`);
    let omitted = false;
    function cell(value: string) {
      if (value.length <= 4096 && Buffer.byteLength(value) <= 4096) return value;
      omitted = true;
      return "…";
    }
    const lines = [
      columns.map((i) => {
        const column = layout[i];
        if (!column) throw new Error("Missing report column.");
        const heading = model.columnTitle(column.id);
        const measure = pivot?.measures[0];
        return cell(i > 0 && measure && measures === 1 ? `${heading}, ${measure.title}` : heading);
      }),
    ];
    for (let row = 0; row < shown; row++)
      lines.push(columns.map((i) => cell(model.cellAt(row, i).text)));
    const totals = model.totalsRow;
    if (totals) lines.push(columns.map((i) => cell(totals.cellAt(i).text)));
    if (omitted) notes.push("Some values were too long to show. Open in Novi for the whole table.");
    return { kind: "table", lines, align: columns.map((i) => layout[i]?.align ?? "start"), notes };
  } finally {
    model.dispose();
  }
}
