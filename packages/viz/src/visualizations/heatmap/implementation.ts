import { type ChartConfig, heatmap } from "herceg";
import { axisTitle, baseOptions, requireColumn } from "../../charts/common.ts";
import { family, isDimension, isMeasure, isTemporal, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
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
          },
          {
            kind: "column",
            key: "y",
            label: "Rows",
            accepts: { role: "dimension" },
            min: 1,
            max: 1,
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
    const reader = new SettingsReader(columns, stored);
    const common = readCommon(reader);
    const dimensions = columns.filter(isDimension);
    // Time across; otherwise the grouping with more values across, fewer down.
    const ranked = [...dimensions].sort((a, b) => {
      if (isTemporal(a) !== isTemporal(b)) return isTemporal(a) ? -1 : 1;
      return statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct;
    });
    const x = reader.column("x", isDimension, () => ranked[0]?.name ?? null);
    const y = reader.column(
      "y",
      (column) => isDimension(column) && column.name !== x,
      () => ranked.find((column) => column.name !== x)?.name ?? null,
    );
    const color = reader.column("color", isMeasure, () => columns.find(isMeasure)?.name ?? null);
    return {
      settings: {
        ...common,
        x,
        y,
        color,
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
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      marks: [
        heatmap(input.table, {
          id: "heatmap",
          x: x.name,
          y: y.name,
          color: color.name,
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
        heatmap: { table: input.table, dimensions: [x.name, y.name], measures: [color.name] },
      },
      truncated: result.truncated,
    };
  },
};
