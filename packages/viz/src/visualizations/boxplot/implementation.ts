import { boxplot, type ChartConfig } from "herceg";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import {
  isSpreadGroup,
  isSpreadValue,
  quartileRules,
  spreadGroup,
  spreadValue,
} from "../../charts/spread.ts";
import { isNumber } from "../../columns.ts";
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
    // A box for each category, of the values that spread most.
    const x = reader.column("x", isSpreadGroup, () => spreadGroup(columns, stats));
    // Of a result with no measure, the first number, a key too: a drawing
    // stored with no choice of values stays as it is.
    const y = reader.column("y", isSpreadValue, () => spreadValue(columns, stats, isNumber));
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
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    // A row with no number has no place in its group's spread: counted. A
    // row with no group is in the "(empty)" box.
    const issues = new IssueList(input);
    rowsMeeting(input.table, [{ column: y.name, need: "value" }], issues);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [
        ...input.fields,
        ...quartileRules(input, { group: x, value: y }, input.table, issues),
      ],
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
        ...(yFormat ? { format: yFormat } : {}),
        ...wholeTicks([y]),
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
