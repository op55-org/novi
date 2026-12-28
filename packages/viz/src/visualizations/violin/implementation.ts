import { type ChartConfig, violin } from "herceg";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  requireColumn,
  valueAxisFormat,
  wholeTicks,
} from "../../charts/common.ts";
import { quartileRules, spreadGroup, spreadValue } from "../../charts/spread.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { IssueList, keptRows, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { isSpreadGroup, isSpreadValue } from "../../suitability.ts";
import type { HercegTable } from "../../table.ts";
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

/**
 * The most violins drawn, the same ones at every size. In a small card (240
 * pixels wide) each of 20 is some six pixels, enough to tell where one is
 * wide and where it is narrow; of 30 they read as strokes.
 */
export const MOST_VIOLINS = 20;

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
    // row with no group is in the "(empty)" violin.
    const issues = new IssueList(input);
    const kept = rowsMeeting(input.table, [{ column: y.name, need: "value" }], issues);
    const small = leaveOutSmallGroups(input.table, x.name, kept);
    issues.add("small-group", x.name, small, { words: { limit: String(MOST_VIOLINS) } });
    // Rows with no number stay where nothing else is left out, so a group
    // with none keeps its place along the axis.
    const rows = small > 0 ? keptRows(input.table, kept, [x.name, y.name]) : input.table;
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: [...input.fields, ...quartileRules(input, { group: x, value: y }, rows, issues)],
      marks: [
        // One violin a category, in the accent: the axis names each.
        violin(rows, {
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
      x: { ...axisTitle(settings.xTitle, context), domain: categoryValues(rows, x.name) },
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
      marks: { violins: { table: rows, dimensions: [x.name], measures: [] } },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/**
 * Past `MOST_VIOLINS` groups, leaves out the rows of all but those with
 * the most rows to draw (of groups alike, those that come first), and
 * returns how many it left out.
 */
function leaveOutSmallGroups(source: HercegTable, group: string, kept: Uint8Array): number {
  const { codes, dictionary } = source.categories(group);
  const sizes = new Int32Array(dictionary.length);
  const order: number[] = [];
  for (let row = 0; row < source.length; row++) {
    const code = codes[row] ?? -1;
    if (!kept[row] || code < 0) continue;
    if (sizes[code] === 0) order.push(code);
    sizes[code] = (sizes[code] ?? 0) + 1;
  }
  if (order.length <= MOST_VIOLINS) return 0;
  const largest = new Set(
    order.sort((a, b) => (sizes[b] ?? 0) - (sizes[a] ?? 0)).slice(0, MOST_VIOLINS),
  );
  let left = 0;
  for (let row = 0; row < source.length; row++) {
    if (!kept[row] || largest.has(codes[row] ?? -1)) continue;
    kept[row] = 0;
    left++;
  }
  return left;
}
