import { boxplot, type ChartConfig } from "herceg";
import {
  axisFormats,
  axisTitle,
  baseOptions,
  categoryValues,
  requireColumn,
  valueAxisFormat,
} from "../../charts/common.ts";
import { family, isMeasure, isNumber, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { IssueList, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";
import { paletteColor } from "../../theme.ts";

export interface BoxPlotSettings extends CommonSettings {
  /** The grouping, a box per value. */
  x: string | null;
  /** The number whose spread each box shows. */
  y: string | null;
  /** Points past the whiskers. */
  outliers: boolean;
  xTitle: string;
  yTitle: string;
}

const groupable = (column: VizColumn) =>
  (family(column) === "string" || family(column) === "boolean") && column.semanticType !== "key";

export const implementation: VisualizationImplementation<BoxPlotSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "A box for each",
            accepts: { families: ["string", "boolean"], exceptSemanticTypes: ["key"] },
            min: 1,
            max: 1,
            owns: ["xTitle"],
          },
          {
            kind: "column",
            key: "y",
            label: "Values",
            accepts: { families: ["number"], exceptSemanticTypes: ["key"] },
            min: 1,
            max: 1,
            owns: ["yTitle"],
          },
          { kind: "toggle", key: "outliers", label: "Points past the whiskers" },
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
    // A box for each category: a grouping of a few values, categories first, then the one with most values.
    const x = reader.column("x", groupable, () => {
      const candidates = columns
        .filter(groupable)
        .map((column) => ({ column, values: statsOf(stats, column.name).distinct }))
        .filter(({ values }) => values >= 2 && values <= 20)
        .sort(
          (a, b) =>
            Number(b.column.semanticType === "category") -
              Number(a.column.semanticType === "category") || b.values - a.values,
        );
      return candidates[0]?.column.name ?? columns.find(groupable)?.name ?? null;
    });
    // The values that spread most: the measure with the most distinct values.
    const y = reader.column(
      "y",
      (column) => isNumber(column) && column.semanticType !== "key",
      () => {
        const spread = columns
          .filter((column) => isMeasure(column))
          .sort((a, b) => statsOf(stats, b.name).distinct - statsOf(stats, a.name).distinct);
        return (spread[0] ?? columns.find(isNumber))?.name ?? null;
      },
    );
    return {
      settings: {
        ...common,
        x,
        y,
        outliers: reader.boolean("outliers", true),
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text("yTitle", columnTitle(columns, common.columns, y)),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a grouping of names for the boxes");
    const y = requireColumn(result.columns, settings.y, "a number whose spread to show");
    const yFormats = axisFormats(valueAxisFormat([y], settings.columns, stats), [y], input.fields);
    // A row with no number has no place in its group's spread: counted. A
    // row with no group is in the "(empty)" box.
    const issues = new IssueList(input);
    rowsMeeting(input.table, [{ column: y.name, need: "value" }], issues);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [...input.fields, ...yFormats.fields],
      marks: [
        // One box a category, in the accent: the axis names each box, and
        // series would put the boxes side by side, each a slice of its band.
        boxplot(input.table, {
          id: "boxes",
          x: x.name,
          y: y.name,
          color: paletteColor(0, context.theme),
          outliers: settings.outliers,
        }),
      ],
      legend: false,
      // The boxes in the order rows first hold their groups, the empty one last.
      x: { ...axisTitle(settings.xTitle, context), domain: categoryValues(input.table, x.name) },
      y: {
        ...axisTitle(settings.yTitle, context),
        ...yFormats.axis,
      },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: { boxes: { table: input.table, dimensions: [x.name], measures: [] } },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
