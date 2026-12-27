import { NoviError, SERIES_SETTINGS_KEY } from "@novi/core";
import { type ChartConfig, radar, referenceOf } from "herceg";
import { partsOf, summedRows } from "../../charts/amounts.ts";
import {
  baseOptions,
  categoryValues,
  chosenFor,
  legendOption,
  requireColumn,
  seriesInfo,
  valueNames,
  withMeasureTitles,
  withSeriesTitles,
} from "../../charts/common.ts";
import { isNameGrouping } from "../../charts/parts.ts";
import { columnNamed, isAdditive, isMeasure, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation } from "../../contracts.ts";
import { labelOf } from "../../fields.ts";
import { IssueList, keptRows, leaveOutRepeated, rowsMeeting } from "../../issues.ts";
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
} from "../../settings.ts";
import { statsOf } from "../../stats.ts";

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

export const implementation: VisualizationImplementation<RadarSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "spokes",
            label: "Spokes",
            accepts: { role: "dimension", families: ["string", "boolean"], minValues: 3 },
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
            owns: [SERIES_SETTINGS_KEY],
            apartFrom: ["spokes"],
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
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const names = columns.filter(isNameGrouping);
    const fits = (column: VizColumn) => {
      const { distinct } = statsOf(stats, column.name);
      return distinct >= 3 && distinct <= MAX_SPOKES;
    };
    const spokes = reader.column("spokes", isNameGrouping, (free) => {
      const open = names.filter(free);
      return (open.find(fits) ?? open[0])?.name ?? null;
    });
    const value = reader.column("value", isMeasure);
    const series = reader.column(
      "series",
      isNameGrouping,
      (free) =>
        names.find((column) => free(column) && statsOf(stats, column.name).distinct <= 8)?.name ??
        null,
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
    const { titles, scale } = chosenFor(keys, settings, context.theme);
    // One shape is named and colored as its measure is; several, as the
    // values of their grouping are.
    const rules = series
      ? withSeriesTitles(input.fields, series.name, titles)
      : withMeasureTitles(input.fields, titles);
    const name = series
      ? valueNames(rules, series.name)
      : () => titles[value.name] ?? labelOf(input.fields, value);
    const info = seriesInfo(keys, name, scale);
    // A missing value leaves its vertex out, as a gap. Rows sharing a spoke
    // and shape are summed where their measure adds up, so the vertex shows
    // their sum; otherwise the last is shown, and the others counted.
    const issues = new IssueList(input);
    const kept = rowsMeeting(input.table, [{ column: value.name, need: "finite" }], issues);
    const place = series ? [spokes.name, series.name] : [spokes.name];
    const summed = isAdditive(value);
    if (!summed) leaveOutRepeated(input.table, place, kept, issues, spokes.name);
    const rows = keptRows(input.table, kept, [...place, value.name]);
    // Herceg has no row to report for a vertex it reduces itself.
    const parts = summed ? partsOf(input, rows, place, value.name) : undefined;
    const reduced =
      parts && parts.length < rows.length
        ? summedRows(input, rows, place, value, rules, { parts })
        : undefined;
    const data = reduced?.table ?? rows;
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: reduced?.fields ?? rules,
      scales: { color: scale },
      legend: legendOption(
        settings.legend,
        info.map((one) => one.label),
        context,
        { issues, column: series?.name ?? value.name, rows: result.rowCount },
      ),
      marks: [
        radar(data, {
          id: "radar",
          category: spokes.name,
          value: value.name,
          ...(series ? { series: series.name } : {}),
          ...(summed ? { reduce: "sum" as const } : {}),
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: info,
      marks: {
        radar: {
          table: data,
          members: reduced?.members,
          dimensions: place,
          measures: [value.name],
          // A vertex' key names its shape, then its spoke, and each is one row of the table.
          rowOf: ({ item = "" }) => {
            const [shape, spoke] = referenceOf("item", item, options.marks)?.item ?? [];
            return Array.from({ length: data.length }, (_, row) => row).find(
              (row) =>
                data.value(spokes.name, row) === spoke &&
                (series === undefined || data.value(series.name, row) === shape),
            );
          },
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
