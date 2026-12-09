import { NoviError } from "@novi/core";
import { type ChartConfig, radar } from "herceg";
import {
  baseOptions,
  categoryValues,
  legendOption,
  requireColumn,
  valueNames,
  withSeriesTitles,
} from "../../charts/common.ts";
import { isNameGrouping } from "../../charts/parts.ts";
import { colorScale } from "../../colors.ts";
import { columnNamed, isMeasure, type VizColumn } from "../../columns.ts";
import type { ChartDrawing, SeriesInfo, VisualizationImplementation } from "../../contracts.ts";
import { labelOf } from "../../fields.ts";
import { asOneSeries, IssueList, keptRows, leaveOutRepeated, rowsMeeting } from "../../issues.ts";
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
            owns: ["seriesSettings"],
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
    // Herceg colors and names a radar's shapes by their series, and takes
    // neither for a radar without one: one shape is drawn as the one value
    // of a series of its own, named as its measure is.
    const fields = [spokes.name, value.name, ...(series ? [series.name] : [])];
    let shapes = series?.name ?? "series";
    while (!series && fields.includes(shapes)) shapes += "_";
    const rules = series
      ? withSeriesTitles(input.fields, series.name, titles)
      : withSeriesTitles(input.fields, shapes, {
          [value.name]: titles[value.name] ?? labelOf(input.fields, value),
        });
    const name = valueNames(rules, shapes);
    const info: SeriesInfo[] = keys.map((key) => ({
      key,
      label: name(key),
      color: scale.map[key] ?? "",
    }));
    // A missing value leaves its vertex out, as a gap; a radar keeps one
    // value a spoke and shape, the last, so rows repeating one are counted.
    const issues = new IssueList(input);
    const kept = rowsMeeting(input.table, [{ column: value.name, need: "finite" }], issues);
    const place = series ? [spokes.name, series.name] : [spokes.name];
    leaveOutRepeated(input.table, place, kept, issues, spokes.name);
    const drawn = keptRows(input.table, kept, fields);
    const rows = series ? drawn : asOneSeries(drawn, fields, shapes, value.name);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields: rules,
      scales: { color: scale },
      legend: legendOption(settings.legend, keys.length, context),
      marks: [
        radar(rows, {
          id: "radar",
          category: spokes.name,
          value: value.name,
          series: shapes,
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: info,
      marks: {
        radar: { table: rows, dimensions: place, measures: [value.name] },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};
