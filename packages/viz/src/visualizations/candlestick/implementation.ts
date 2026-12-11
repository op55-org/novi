import { type ChartConfig, candlestick } from "herceg";
import {
  baseOptions,
  firstTime,
  requireColumn,
  timeAxisFormat,
  valueAxisFormat,
  weekStartOf,
  wholeTicks,
} from "../../charts/common.ts";
import { isDimension, isNumber, isTemporal } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { IssueList, keptRows, rowsMeeting } from "../../issues.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { priceColumns } from "../../suitability.ts";

export interface CandlestickSettings extends CommonSettings {
  x: string | null;
  open: string | null;
  high: string | null;
  low: string | null;
  close: string | null;
  style: "candles" | "bars";
}

export const implementation: VisualizationImplementation<CandlestickSettings> = {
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
    const reader = new SettingsReader(columns, stored, implementation.panel);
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
    const prices = [open, high, low, close];
    const format = valueAxisFormat(prices, settings.columns, stats);
    // A candle needs its period and all four prices; Herceg draws none
    // missing one. Its open and close lie between its low and its high: a
    // row whose do not cannot be drawn as a candle (Herceg would draw a
    // high below the body nowhere), and is left out and counted.
    const issues = new IssueList(input);
    const kept = rowsMeeting(
      input.table,
      [x, open, high, low, close].map((column) => ({ column: column.name, need: "value" })),
      issues,
    );
    const opens = input.table.numbers(open.name);
    const highs = input.table.numbers(high.name);
    const lows = input.table.numbers(low.name);
    const closes = input.table.numbers(close.name);
    let outside = 0;
    for (let row = 0; row < input.table.length; row++) {
      if (!kept[row]) continue;
      const ends = [opens[row] ?? 0, closes[row] ?? 0];
      if ((lows[row] ?? 0) > Math.min(...ends) || (highs[row] ?? 0) < Math.max(...ends)) {
        kept[row] = 0;
        outside++;
      }
    }
    issues.add("outside-range", low.name, outside);
    const table = keptRows(input.table, kept, [x.name, open.name, high.name, low.name, close.name]);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: input.fields,
      legend: false,
      marks: [
        candlestick(table, {
          id: "candles",
          x: x.name,
          open: open.name,
          high: high.name,
          low: low.name,
          close: close.name,
          ...(settings.style === "bars" ? { variant: "ohlc" as const } : {}),
        }),
      ],
      ...weekStartOf(x, firstTime(input.table, x.name), input.result.timeZone),
      x: timeAxisFormat(input.fields, x),
      y: { zero: false, ...(format ? { format } : {}), ...wholeTicks(prices) },
    };
    return {
      kind: "chart",
      options,
      series: [],
      marks: { candles: { table, dimensions: [x.name], measures: [close.name] } },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
