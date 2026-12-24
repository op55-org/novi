import { type ChartConfig, violin } from "herceg";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import { isSpreadGroup, isSpreadValue, spreadGroup, spreadValue } from "../../charts/spread.ts";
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

export interface ViolinSettings extends CommonSettings {
  /** The grouping, a violin per value. */
  x: string | null;
  /** The number whose spread each violin shows. */
  y: string | null;
  /** The quartiles, the whiskers, and the median, drawn inside each violin. */
  box: boolean;
  /**
   * How wide each violin is at its widest: all alike, or by how many rows
   * it has, so a group of few reads as one.
   */
  width: "same" | "rows";
  xTitle: string;
  yTitle: string;
}

export const implementation: VisualizationImplementation<ViolinSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "A violin for each",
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
        ],
      },
      {
        title: "Display",
        controls: [
          { kind: "toggle", key: "box", label: "Median and quartiles" },
          {
            kind: "choice",
            key: "width",
            label: "Width",
            options: [
              { value: "same", label: "Same for each" },
              { value: "rows", label: "By number of rows" },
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
    const x = reader.column("x", isSpreadGroup, () => spreadGroup(columns, stats));
    const y = reader.column("y", isSpreadValue, () => spreadValue(columns, stats));
    return {
      settings: {
        ...common,
        x,
        y,
        box: reader.boolean("box", true),
        width: reader.choice("width", ["same", "rows"] as const, "same"),
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text("yTitle", columnTitle(columns, common.columns, y)),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a grouping of names for the violins");
    const y = requireColumn(result.columns, settings.y, "a number whose spread to show");
    // A row with no number has no place in its group's spread: counted. A
    // row with no group is in the "(empty)" violin. The rows stay, so a
    // group with no number keeps its place along the axis.
    const issues = new IssueList(input);
    rowsMeeting(input.table, [{ column: y.name, need: "value" }], issues);
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: input.fields,
      marks: [
        // One violin a category, in the accent: the axis names each.
        violin(input.table, {
          id: "violins",
          x: x.name,
          y: y.name,
          color: paletteColor(0, context.theme),
          // Each ends at its least and greatest value: past them there are
          // no rows, and a density would draw some (amounts below zero).
          cut: 0,
          inner: settings.box ? "box" : "none",
          densityNorm: settings.width === "rows" ? "count" : "width",
        }),
      ],
      legend: false,
      // In the order rows first hold their groups, the empty one last.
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
      marks: { violins: { table: input.table, dimensions: [x.name], measures: [] } },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
