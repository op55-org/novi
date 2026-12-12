import { type ChartConfig, heatmap } from "herceg";
import { summedRows } from "../../charts/amounts.ts";
import { axisTitle, baseOptions, requireColumn } from "../../charts/common.ts";
import {
  family,
  isAdditive,
  isDimension,
  isMeasure,
  isTemporal,
  type VizColumn,
} from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { carriedAsDigits } from "../../exact.ts";
import { IssueList, keptRows, leaveOutRepeated, type Needed, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";

export interface HeatmapSettings extends CommonSettings {
  x: string | null;
  y: string | null;
  color: string | null;
  /**
   * How values are placed along the color ramp: evenly, or by their
   * logarithm, for values spanning several orders. Never logarithmic
   * unless chosen, and only where every value is above zero.
   */
  colorScale: "linear" | "log";
  xTitle: string;
  yTitle: string;
}

export const implementation: VisualizationImplementation<HeatmapSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "Columns",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "y",
            label: "Rows",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
            owns: ["yTitle"],
            apartFrom: ["x"],
          },
          {
            kind: "column",
            key: "color",
            label: "Color by",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
          },
        ],
      },
      {
        title: "Display",
        controls: [
          {
            kind: "choice",
            key: "colorScale",
            label: "Color scale",
            options: [
              { value: "linear", label: "Linear" },
              { value: "log", label: "Logarithmic" },
            ],
          },
        ],
      },
      {
        title: "Axes",
        controls: [
          { kind: "text", key: "xTitle", label: "X axis title" },
          { kind: "text", key: "yTitle", label: "Y axis title" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const dimensions = columns.filter(isDimension);
    // Time across; otherwise the grouping with more values across, fewer down.
    const ranked = [...dimensions].sort((a, b) => {
      if (isTemporal(a) !== isTemporal(b)) return isTemporal(a) ? -1 : 1;
      return statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct;
    });
    const x = reader.column("x", isDimension, (free) => ranked.find(free)?.name ?? null);
    const y = reader.column("y", isDimension, (free) => ranked.find(free)?.name ?? null);
    const color = reader.column("color", isMeasure, () => columns.find(isMeasure)?.name ?? null);
    // A cell's value is a row's or a sum of rows': above zero where every row's is.
    let colorScale = reader.choice("colorScale", ["linear", "log"] as const, "linear");
    const lowest = color === null ? undefined : statsOf(stats, color).min;
    if (colorScale === "log" && !(typeof lowest === "number" && lowest > 0)) {
      reader.issues.push({
        key: "colorScale",
        message: "Logarithmic colors need values above zero; the colors are linear.",
      });
      colorScale = "linear";
    }
    return {
      settings: {
        ...common,
        x,
        y,
        color,
        colorScale,
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text("yTitle", columnTitle(columns, common.columns, y)),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const x = requireColumn(result.columns, settings.x, "a grouping for the columns");
    const y = requireColumn(result.columns, settings.y, "a grouping for the rows");
    const color = requireColumn(result.columns, settings.color, "a number to color the cells by");
    const banded = (column: VizColumn) =>
      family(column) !== "string" && family(column) !== "boolean";
    // A cell needs a place along each axis (a grouping with no value is the
    // empty band); one with no value is a gap. Rows sharing a cell are
    // summed where their measure adds up, so the cell and the color key
    // show their sum; otherwise the last is shown, and the others counted.
    const issues = new IssueList(input);
    const needs: Needed[] = [x, y]
      .filter(banded)
      .map((column) => ({ column: column.name, need: "value" as const }));
    needs.push({ column: color.name, need: "finite" });
    const kept = rowsMeeting(input.table, needs, issues);
    const summed = isAdditive(color);
    if (!summed) leaveOutRepeated(input.table, [x.name, y.name], kept, issues, x.name);
    const rows = keptRows(input.table, kept, [x.name, y.name, color.name]);
    const reduced =
      summed && carriedAsDigits(color)
        ? summedRows(input, rows, [x.name, y.name], color, input.fields)
        : undefined;
    const data = reduced?.table ?? rows;
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: reduced?.fields ?? input.fields,
      marks: [
        heatmap(data, {
          id: "heatmap",
          x: x.name,
          y: y.name,
          color: color.name,
          ...(settings.colorScale === "log" ? { colorType: "log" as const } : {}),
          ...(summed ? { reduce: "sum" as const } : {}),
          ...(banded(x) ? { xBanded: true } : {}),
          ...(banded(y) ? { yBanded: true } : {}),
        }),
      ],
      x: axisTitle(settings.xTitle, context),
      y: axisTitle(settings.yTitle, context),
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        heatmap: {
          table: data,
          members: reduced?.members,
          dimensions: [x.name, y.name],
          measures: [color.name],
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
