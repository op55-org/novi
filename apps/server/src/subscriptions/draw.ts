import { NoviError, REPORT_LIMITS } from "@novi/core";
import {
  asTable,
  checkPicture,
  drawPicture,
  drawsAsPicture,
  drawVisualization,
  drawWith,
  gridModelOptions,
  loadChosen,
  noticeTexts,
  pivotModelOptions,
  TABLE_VISUALIZATION,
  type ToldAsTable,
  toHercegTable,
  type VisualizationRegistry,
  visibleKey,
} from "@novi/viz";
import { Resvg } from "@resvg/resvg-js";
import { createGridModel } from "herceg/grid/model";
import { createPivotGridModel } from "herceg/grid/pivot";
import { canDraw, coveredText, fontCoverage, fontFiles } from "./fonts.ts";
import type { Answer, PictureRequest } from "./pictures.ts";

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

/**
 * Build a drawing from a result that was authorized for this recipient, with the server's
 * visualizations. `begins` is called once all it may be drawn with is loaded.
 */
export async function draw(
  registry: VisualizationRegistry,
  { title, result, choice, locale }: PictureRequest,
  coverage: Uint8Array = fontCoverage(),
  begins: () => void = () => {},
): Promise<Answer> {
  const context = {
    theme: "light" as const,
    locale,
    width: 304,
    height: 360,
    timeZone: result.timeZone,
    mode: "static" as const,
  };
  const { type, implementation, settings, stats } = await loadChosen(registry, result, choice);
  // What a picture that cannot write all its text is shown as.
  if (registry.get(TABLE_VISUALIZATION)) await registry.load(TABLE_VISUALIZATION);
  begins();
  const drawn = drawWith(implementation, type, result, settings, context, stats);
  let { drawing } = drawn;
  let chart: ToldAsTable | null = null;
  if (drawsAsPicture(drawing)) {
    const picture = drawPicture(
      implementation,
      type,
      result,
      settings,
      { ...context, title, separateNotes: true },
      stats,
    );
    chart = asTable(implementation, drawn, result, settings);
    const shown = new Set(chart.columns);
    const labelsFit = result.data.every((data, i) => {
      if (!shown.has(result.columns[i]?.name ?? "")) return true;
      return (Array.isArray(data) ? data : data.dictionary).every(
        (value) => typeof value !== "string" || coveredText(coverage, visibleKey(value)),
      );
    });
    if (labelsFit && canDraw(coverage, picture.svg))
      return {
        kind: "picture",
        // What the picture says it is: the chart's own title, or the one given for it.
        title: chart.title || title,
        content: rasterize(picture.svg),
        description: picture.description,
        summary:
          drawing.kind === "tile" ? "" : `${result.rowCount} rows. Open in Novi to see the chart.`,
      };
    drawing = (
      await drawVisualization(
        registry,
        result,
        { type: TABLE_VISUALIZATION, settings: chart.settings },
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
    const measures = pivot?.measures.length ?? 1;
    // Rows of a table are read across. A pivot's and a chart's columns each stand for a part of it.
    const columns = layout.slice(0, pivot || chart ? 11 : 3).map((_, i) => i);
    if (layout.length > columns.length) {
      // Keep complete groups where possible. If even one group and its totals
      // exceed ten cells, show the same five measures from each.
      if (pivot?.totals) {
        const totals = Math.min(measures, 5);
        const values = measures > 5 ? 5 : Math.floor((10 - totals) / measures) * measures;
        columns.length = 1 + values;
        for (let i = 0; i < totals; i++) columns.push(layout.length - measures + i);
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
    if (chart)
      notes.unshift(
        "This chart is shown as a table because a picture could not write all its text.",
      );
    return {
      kind: "table",
      ...(chart?.title ? { title: chart.title } : {}),
      ...(chart?.description ? { description: chart.description } : {}),
      lines,
      align: columns.map((i) => layout[i]?.align ?? "start"),
      notes,
    };
  } finally {
    model.dispose();
  }
}
