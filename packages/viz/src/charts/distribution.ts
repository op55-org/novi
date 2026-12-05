import {
  boxplot,
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  heatmap,
  histogram,
  table,
} from "herceg";
import { colorScale } from "../colors.ts";
import {
  columnNamed,
  family,
  isBinned,
  isDimension,
  isMeasure,
  isNumber,
  isTemporal,
  type VizColumn,
} from "../columns.ts";
import type { ChartDrawing, SeriesInfo, VisualizationImplementation } from "../contracts.ts";
import {
  type CommonSettings,
  columnsSection,
  columnTitle,
  readCommon,
  SettingsReader,
  titleSection,
} from "../settings.ts";
import { statsOf } from "../stats.ts";
import { paletteColor } from "../theme.ts";
import {
  baseOptions,
  categoryValues,
  legendOption,
  requireColumn,
  valueAxisFormat,
} from "./common.ts";

/** Histograms, heatmaps, and box plots: how values spread. */

// Histogram.

export interface HistogramSettings extends CommonSettings {
  /** The number binned: a grouping already binned, or a column of rows. */
  x: string | null;
  /** The count (or other measure) of each bin of a binned grouping; null counts rows. */
  value: string | null;
  /** Bins, about this many, where the rows are binned here; null for automatic. */
  bins: number | null;
  xTitle: string;
  yTitle: string;
}

const binnable = (column: VizColumn) =>
  isNumber(column) && (isBinned(column) || !isDimension(column));

export const histogramImplementation: VisualizationImplementation<HistogramSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "Values",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Height",
            help: "Leave empty to count rows.",
            accepts: { role: "measure", families: ["number"] },
            min: 0,
            max: 1,
          },
          {
            kind: "number",
            key: "bins",
            label: "About this many bins",
            min: 2,
            max: 200,
            integer: true,
            advanced: true,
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

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const common = readCommon(reader);
    const x = reader.column(
      "x",
      binnable,
      () => (columns.find(isBinned) ?? columns.find(binnable))?.name ?? null,
    );
    const xColumn = columnNamed(columns, x);
    const binned = xColumn !== undefined && isBinned(xColumn);
    const value = binned
      ? reader.column(
          "value",
          (column) => isMeasure(column) && column.name !== x,
          () => columns.find((column) => isMeasure(column) && column.name !== x)?.name ?? null,
          true,
        )
      : null;
    const bins = reader.number("bins", null);
    return {
      settings: {
        ...common,
        x,
        value,
        bins: bins === null ? null : Math.min(200, Math.max(2, Math.round(bins))),
        xTitle: reader.text("xTitle", columnTitle(columns, common.columns, x)),
        yTitle: reader.text(
          "yTitle",
          value === null ? "Rows" : columnTitle(columns, common.columns, value),
        ),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a number to bin");
    const value = columnNamed(result.columns, settings.value);
    const color = paletteColor(0, context.theme);
    let data = input.table;
    let mark: ChartMark;
    if (x.binning !== undefined) {
      // Bins the query made: each row is a bin, at its lower edge. Drawn at
      // the bins' middles so each falls inside its own bin, weighted by its value.
      const { width, origin } = x.binning;
      const edges = input.table.numbers(x.name);
      const weights = value ? input.table.numbers(value.name) : undefined;
      const centers = new Float64Array(input.table.length);
      const heights = new Float64Array(input.table.length);
      for (let row = 0; row < input.table.length; row++) {
        centers[row] = (edges[row] ?? Number.NaN) + width / 2;
        heights[row] = weights ? (weights[row] ?? 0) : 1;
      }
      const columns: Record<string, ColumnInput> = {
        [x.name]: centers,
        [value?.name ?? "__rows"]: heights,
      };
      data = table(columns, { origin: input.table });
      mark = histogram(data, {
        id: "histogram",
        x: x.name,
        weight: value?.name ?? "__rows",
        bins: { step: width, start: origin },
        fill: color,
        fillOpacity: 0.9,
      });
    } else {
      mark = histogram(data, {
        id: "histogram",
        x: x.name,
        ...(settings.bins !== null ? { bins: settings.bins } : {}),
        fill: color,
        fillOpacity: 0.9,
      });
    }
    const xFormat = valueAxisFormat([x], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      marks: [mark],
      legend: false,
      x: {
        ...(settings.xTitle.trim() ? { title: settings.xTitle } : {}),
        ...(xFormat ? { format: xFormat } : {}),
      },
      y: { ...(settings.yTitle.trim() ? { title: settings.yTitle } : {}) },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        histogram: { table: data, dimensions: [x.name], measures: value ? [value.name] : [] },
      },
      truncated: result.truncated,
    };
  },
};

// Heatmap.

export interface HeatmapSettings extends CommonSettings {
  x: string | null;
  y: string | null;
  color: string | null;
  xTitle: string;
  yTitle: string;
}

export const heatmapImplementation: VisualizationImplementation<HeatmapSettings> = {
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
    const { result, settings } = input;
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
      x: { ...(settings.xTitle.trim() ? { title: settings.xTitle } : {}) },
      y: { ...(settings.yTitle.trim() ? { title: settings.yTitle } : {}) },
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

// Box plot.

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

export const boxPlotImplementation: VisualizationImplementation<BoxPlotSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "A box for each",
            accepts: { families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "y",
            label: "Values",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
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
    const reader = new SettingsReader(columns, stored);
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
    const keys = categoryValues(input.table, x.name);
    const scale = colorScale(keys, context.theme);
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: key,
      color: scale.map[key] ?? "",
    }));
    const yFormat = valueAxisFormat([y], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      marks: [
        boxplot(input.table, {
          id: "boxes",
          x: x.name,
          y: y.name,
          color: x.name,
          outliers: settings.outliers,
        }),
      ],
      scales: { color: scale },
      legend: legendOption("none", keys.length),
      x: { ...(settings.xTitle.trim() ? { title: settings.xTitle } : {}) },
      y: {
        ...(settings.yTitle.trim() ? { title: settings.yTitle } : {}),
        ...(yFormat ? { format: yFormat } : {}),
      },
    };
    return {
      kind: "chart",
      options,
      series,
      marks: { boxes: { table: input.table, dimensions: [x.name], measures: [] } },
      truncated: result.truncated,
    };
  },
};
