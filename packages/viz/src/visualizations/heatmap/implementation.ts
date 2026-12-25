import { type ChartConfig, heatmap } from "herceg";
import { partsOf, summedRows, sumsNeedDigits } from "../../charts/amounts.ts";
import { axisTitle, baseOptions, requireColumn } from "../../charts/common.ts";
import { cellSums, type RampScale, rampControl, rampKey, readRamp } from "../../charts/ramp.ts";
import {
  family,
  isAdditive,
  isDimension,
  isMeasure,
  isTemporal,
  type VizColumn,
} from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { valueWriter } from "../../fields.ts";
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
  colorScale: RampScale;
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
        controls: [rampControl()],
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
    return {
      settings: {
        ...common,
        x,
        y,
        color,
        colorScale: readRamp(reader, stats, color),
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
    const place = [x.name, y.name];
    const parts = summed ? partsOf(input, rows, place, color.name) : [];
    const reduced =
      summed && sumsNeedDigits(input, rows, color, input.fields, parts)
        ? summedRows(input, rows, place, color, input.fields, { parts })
        : undefined;
    const data = reduced?.table ?? rows;
    const fields = reduced?.fields ?? input.fields;
    const write = valueWriter(fields, color, context);
    const cells =
      summed && reduced === undefined
        ? cellSums(data, [x.name, y.name], color.name)
        : data.numbers(color.name);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      ...rampKey(
        context,
        cells,
        { name: color.name, title: write.label, write: (value) => write.text(value) },
        issues,
        result.rowCount,
      ),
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
