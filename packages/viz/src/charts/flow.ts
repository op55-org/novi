import { NoviError } from "@novi/core";
import { type ChartConfig, candlestick, radar, sankey } from "herceg";
import { colorScale } from "../colors.ts";
import {
  columnNamed,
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
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readCommon,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../settings.ts";
import { statsOf } from "../stats.ts";
import { priceColumns } from "../suitability.ts";
import {
  baseOptions,
  categoryValues,
  legendOption,
  requireColumn,
  valueAxisFormat,
  withSeriesTitles,
} from "./common.ts";
import { drawableRows, isNameGrouping, leftOutNote } from "./parts.ts";

/** Sankey diagrams, radars, and candlesticks. */

// Sankey.

export interface SankeySettings extends CommonSettings {
  source: string | null;
  target: string | null;
  value: string | null;
  labels: boolean;
}

export const sankeyImplementation: VisualizationImplementation<SankeySettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "source",
            label: "From",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "target",
            label: "To",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Width",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
          },
          { kind: "toggle", key: "labels", label: "Names and values" },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.filter(isNameGrouping);
    const source = reader.column("source", isNameGrouping, () => names[0]?.name ?? null);
    const target = reader.column(
      "target",
      (column) => isNameGrouping(column) && column.name !== source,
      () => names.find((column) => column.name !== source)?.name ?? null,
    );
    const value = reader.column("value", isMeasure, () => columns.find(isMeasure)?.name ?? null);
    return {
      settings: {
        ...readCommon(reader),
        source,
        target,
        value,
        labels: reader.boolean("labels", true),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings } = input;
    const source = requireColumn(
      result.columns,
      settings.source,
      "a grouping the flows start from",
    );
    const target = requireColumn(result.columns, settings.target, "a grouping the flows go to");
    const value = requireColumn(result.columns, settings.value, "a number for the flows' widths");
    const { table: rows, left } = drawableRows(input.table, [source.name, target.name], value.name);
    const options: ChartConfig = {
      ...baseOptions(input, settings, { notes: leftOutNote(left) }),
      legend: false,
      marks: [
        sankey(rows, {
          id: "sankey",
          source: source.name,
          target: target.name,
          value: value.name,
          labels: settings.labels,
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: {
        sankey: { table: rows, dimensions: [source.name, target.name], measures: [value.name] },
      },
      truncated: result.truncated,
    };
  },
};

// Radar.

export interface RadarSettings extends CommonSettings {
  /** The grouping whose values are the spokes. */
  spokes: string | null;
  /** The measure along the spokes. */
  value: string | null;
  /** A grouping drawn as a polygon per value; none draws one polygon. */
  series: string | null;
  legend: LegendPlace;
  seriesSettings: Record<string, SeriesSettings>;
}

/** Radars read from 3 to this many spokes. */
const MAX_SPOKES = 24;

export const radarImplementation: VisualizationImplementation<RadarSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "spokes",
            label: "Spokes",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "value",
            label: "Along the spokes",
            accepts: { role: "measure", families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "series",
            label: "A shape for each",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 0,
            max: 1,
          },
        ],
      },
      { title: "Display", controls: [legendControl()] },
      seriesSection(),
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const names = columns.filter(isNameGrouping);
    const fits = (column: VizColumn) => {
      const { distinct } = statsOf(stats, column.name);
      return distinct >= 3 && distinct <= MAX_SPOKES;
    };
    const spokes = reader.column(
      "spokes",
      isNameGrouping,
      () => (names.find(fits) ?? names[0])?.name ?? null,
    );
    const value = reader.column("value", isMeasure, () => columns.find(isMeasure)?.name ?? null);
    const series = reader.column(
      "series",
      (column) => isNameGrouping(column) && column.name !== spokes,
      () =>
        names.find((column) => column.name !== spokes && statsOf(stats, column.name).distinct <= 8)
          ?.name ?? null,
      true,
    );
    return {
      settings: {
        ...readCommon(reader),
        spokes,
        value,
        series,
        legend: reader.choice("legend", LEGEND_PLACES, series === null ? "none" : "top"),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const spokes = requireColumn(result.columns, settings.spokes, "a grouping for the spokes");
    const value = requireColumn(result.columns, settings.value, "a number along the spokes");
    const series = columnNamed(result.columns, settings.series);
    const count = categoryValues(input.table, spokes.name).length;
    if (count < 3) {
      throw new NoviError(
        "unsupported",
        "A radar needs at least three spokes: a grouping with three or more values.",
      );
    }
    const keys = series ? categoryValues(input.table, series.name) : [value.name];
    const overrides: Record<string, string> = {};
    const titles: Record<string, string> = {};
    for (const key of keys) {
      const own = settings.seriesSettings[key];
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, context.theme, overrides);
    const fields = series ? withSeriesTitles(input.fields, series.name, titles) : input.fields;
    const info: SeriesInfo[] = keys.map((key) => ({
      key,
      label: titles[key] ?? key,
      color: scale.map[key] ?? "",
    }));
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      scales: { color: scale },
      legend: legendOption(settings.legend, keys.length, context),
      marks: [
        radar(input.table, {
          id: "radar",
          category: spokes.name,
          value: value.name,
          ...(series ? { series: series.name } : {}),
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: info,
      marks: {
        radar: {
          table: input.table,
          dimensions: series ? [spokes.name, series.name] : [spokes.name],
          measures: [value.name],
        },
      },
      truncated: result.truncated,
    };
  },
};

// Candlestick.

export interface CandlestickSettings extends CommonSettings {
  x: string | null;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  style: "candles" | "bars";
}

export const candlestickImplementation: VisualizationImplementation<CandlestickSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "x",
            label: "Periods",
            accepts: { families: ["temporal"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "open",
            label: "Open",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "high",
            label: "High",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "low",
            label: "Low",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "close",
            label: "Close",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "choice",
            key: "style",
            label: "Style",
            options: [
              { value: "candles", label: "Candles" },
              { value: "bars", label: "Open-high-low-close bars" },
            ],
          },
        ],
      },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, _stats, stored) {
    const reader = new SettingsReader(columns, stored);
    const named = priceColumns(columns);
    const numbers = columns
      .filter((column) => isNumber(column) && !isDimension(column))
      .map((column) => column.name);
    const price = (key: "open" | "high" | "low" | "close", index: number) =>
      reader.column(
        key,
        (column) => isNumber(column),
        () => named?.[key] ?? numbers[index] ?? null,
      );
    return {
      settings: {
        ...readCommon(reader),
        x: reader.column(
          "x",
          isTemporal,
          () =>
            columns.find((column) => isTemporal(column) && isDimension(column))?.name ??
            columns.find(isTemporal)?.name ??
            null,
        ),
        open: price("open", 0),
        high: price("high", 1),
        low: price("low", 2),
        close: price("close", 3),
        style: reader.choice("style", ["candles", "bars"] as const, "candles"),
      },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, stats } = input;
    const x = requireColumn(result.columns, settings.x, "a time grouping");
    const open = requireColumn(result.columns, settings.open, "an opening value");
    const high = requireColumn(result.columns, settings.high, "a high value");
    const low = requireColumn(result.columns, settings.low, "a low value");
    const close = requireColumn(result.columns, settings.close, "a closing value");
    const format = valueAxisFormat([open, high, low, close], settings.columns, stats);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      legend: false,
      marks: [
        candlestick(input.table, {
          id: "candles",
          x: x.name,
          open: open.name,
          high: high.name,
          low: low.name,
          close: close.name,
          ...(settings.style === "bars" ? { variant: "ohlc" as const } : {}),
        }),
      ],
      y: { zero: false, ...(format ? { format } : {}) },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: { candles: { table: input.table, dimensions: [x.name], measures: [close.name] } },
      truncated: result.truncated,
    };
  },
};
