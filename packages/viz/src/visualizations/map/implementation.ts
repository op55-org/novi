import { SERIES_SETTINGS_KEY } from "@novi/core";
import {
  type ChartConfig,
  type FeatureCollection,
  fromGeoJSON,
  geopoint,
  geoshape,
  type Schema,
  type Table,
} from "herceg";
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
import {
  columnNamed,
  isDimension,
  isLatitude,
  isLongitude,
  isMeasure,
  isNumber,
} from "../../columns.ts";
import type {
  ChartDrawing,
  SeriesInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { IssueList, keptRows, type Needed, rowsMeeting } from "../../issues.ts";
import world from "../../maps/world.json" with { type: "json" };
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
import type { HercegTable } from "../../table.ts";
import { chromeColors, paletteColor } from "../../theme.ts";

/**
 * A map of points: a point per row at its latitude and longitude, sized by
 * a measure and colored by a grouping, over the world's countries (Natural
 * Earth's 1:110m outlines, public domain). The view fits the points.
 */
export interface MapSettings extends CommonSettings {
  latitude: string | null;
  longitude: string | null;
  size: string | null;
  color: string | null;
  /** The column naming each point in tooltips. */
  name: string | null;
  legend: LegendPlace;
  seriesSettings: Record<string, SeriesSettings>;
}

let countries: Table<Schema> | undefined;

/** The world's countries, read once. */
function worldTable(): Table<Schema> {
  countries ??= fromGeoJSON(world as FeatureCollection);
  return countries;
}

export const implementation: VisualizationImplementation<MapSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "latitude",
            label: "Latitude",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
          },
          {
            kind: "column",
            key: "longitude",
            label: "Longitude",
            accepts: { families: ["number"] },
            min: 1,
            max: 1,
            apartFrom: ["latitude"],
          },
          {
            kind: "column",
            key: "size",
            label: "Point size",
            accepts: { role: "measure", families: ["number"] },
            min: 0,
            max: 1,
            apartFrom: ["latitude", "longitude"],
          },
          {
            kind: "column",
            key: "color",
            label: "Color by",
            accepts: { role: "dimension", families: ["string", "boolean"] },
            min: 0,
            max: 1,
            owns: [SERIES_SETTINGS_KEY],
          },
          {
            kind: "column",
            key: "name",
            label: "Named by",
            accepts: { families: ["string"] },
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
    const reader = new SettingsReader(columns, stored, implementation.panel);
    // Any number a person chooses places points; values no place has are
    // left out and counted. Chosen automatically, only coordinates.
    const latitude = reader.column(
      "latitude",
      isNumber,
      (free) => columns.find((column) => isLatitude(column) && free(column))?.name ?? null,
    );
    const longitude = reader.column(
      "longitude",
      isNumber,
      (free) => columns.find((column) => isLongitude(column) && free(column))?.name ?? null,
    );
    const size = reader.column(
      "size",
      isMeasure,
      (free) => columns.find((column) => isMeasure(column) && free(column))?.name ?? null,
      true,
    );
    const color = reader.column(
      "color",
      isNameGrouping,
      () => {
        const candidate = columns.find(isNameGrouping);
        if (!candidate) return null;
        const { distinct } = statsOf(stats, candidate.name);
        return distinct <= 8 && distinct < stats.rowCount ? candidate.name : null;
      },
      true,
    );
    const name = reader.column(
      "name",
      (column) => column.baseType === "string",
      () =>
        (
          columns.find(
            (column) =>
              column.semanticType === "city" ||
              column.semanticType === "name" ||
              column.semanticType === "title",
          ) ?? columns.find((column) => column.baseType === "string" && isDimension(column))
        )?.name ?? null,
      true,
    );
    return {
      settings: {
        ...readCommon(reader),
        latitude,
        longitude,
        size,
        color,
        name,
        // A key of its colors, or of its sizes, is shown at the top.
        legend: reader.choice(
          "legend",
          LEGEND_PLACES,
          color === null && size === null ? "none" : "top",
        ),
        seriesSettings: readSeriesSettings(reader),
      },
      issues: reader.issues,
    };
  },

  variations(columns): StoredSettings[] {
    // Colored by a grouping it would not color by itself: one of many values,
    // or the one it names its points by.
    const grouping = columns.find(isNameGrouping);
    return grouping ? [{ color: grouping.name }] : [];
  },

  build(input): ChartDrawing {
    const { result, settings, context, table } = input;
    const latitude = requireColumn(result.columns, settings.latitude, "a latitude");
    const longitude = requireColumn(result.columns, settings.longitude, "a longitude");
    const size = columnNamed(result.columns, settings.size);
    const color = columnNamed(result.columns, settings.color);
    const name = columnNamed(result.columns, settings.name);

    const keys = color ? categoryValues(table, color.name) : [];
    const overrides: Record<string, string> = {};
    const titles: Record<string, string> = {};
    for (const key of keys) {
      const own = settings.seriesSettings[key];
      if (own?.color) overrides[key] = own.color;
      if (own?.title) titles[key] = own.title;
    }
    const scale = colorScale(keys, context.theme, overrides);
    const fields = color ? withSeriesTitles(input.fields, color.name, titles) : input.fields;
    const pointName = color ? valueNames(fields, color.name) : (key: string) => key;
    const series: SeriesInfo[] = keys.map((key) => ({
      key,
      label: pointName(key),
      color: scale.map[key] ?? "",
    }));
    const chrome = chromeColors(context.theme);
    // A point needs coordinates, and a size where points are sized.
    const issues = new IssueList(input);
    const needs: Needed[] = [
      { column: latitude.name, need: "latitude" },
      { column: longitude.name, need: "longitude" },
    ];
    if (size) needs.push({ column: size.name, need: "zero-or-more" });
    const points = keptRows(
      table,
      rowsMeeting(table, needs, issues),
      [latitude, longitude, size, color, name].flatMap((column) => (column ? [column.name] : [])),
    );

    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      projection: projectionFor(points, latitude.name, longitude.name),
      legend: legendOption(
        settings.legend,
        series.map((one) => one.label),
        context,
        color ? { issues, column: color.name, rows: result.rowCount } : undefined,
        size ? [{ mark: "points", channel: "size" }] : [],
      ),
      ...(color ? { scales: { color: scale } } : {}),
      marks: [
        geoshape(worldTable(), {
          id: "countries",
          labelField: "name",
          stroke: chrome.card,
          strokeWidth: 0.6,
        }),
        geopoint(points, {
          id: "points",
          latitude: latitude.name,
          longitude: longitude.name,
          ...(size ? { size: size.name, radiusRange: [3, 18] as [number, number] } : { radius: 4 }),
          ...(color ? { series: color.name } : { color: paletteColor(0, context.theme) }),
          ...(name ? { labelField: name.name } : {}),
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series,
      // The countries are the ground the points stand on, no row of the result.
      annotations: ["countries"],
      marks: {
        points: {
          table: points,
          // Every grouping that makes a point's row its own: its name, its
          // place, and the grouping its color shows.
          dimensions: [name?.name, latitude.name, longitude.name, color?.name].filter(
            (entry): entry is string => entry !== undefined,
          ),
          measures: size ? [size.name] : [],
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/**
 * The projection that shows the points drawn: the world in an equal-area
 * projection for points spread over it, else the points' box with a
 * margin, in a conformal one that keeps a country's shape. Mercator
 * cannot draw past 85° and stretches the world toward the poles, so it
 * is chosen only while the box, margin and all, stays within
 * `MERCATOR_BAND`; points nearer a pole are shown on the world in Equal
 * Earth, which draws every latitude. Either way every point drawn is in
 * view, and the box never collapses to nothing.
 */
function projectionFor(
  points: HercegTable,
  latitude: string,
  longitude: string,
): NonNullable<ChartConfig["projection"]> {
  const lat = extent(points.numbers(latitude));
  const lon = extent(points.numbers(longitude));
  if (lat === undefined || lon === undefined) return { type: "equal-earth", fit: "world" };
  const width = lon.max - lon.min;
  const height = lat.max - lat.min;
  if (width > 90 || height > 50) return { type: "equal-earth", fit: "world" };
  // A margin of a fifth each way, and at least a region's span (12° by 7°),
  // so points in one country show the country and its neighbors.
  const padX = Math.max(width * 0.2, (12 - width) / 2);
  const padY = Math.max(height * 0.2, (7 - height) / 2);
  const south = lat.min - padY;
  const north = lat.max + padY;
  if (south < -MERCATOR_BAND || north > MERCATOR_BAND) {
    return { type: "equal-earth", fit: "world" };
  }
  const clampLon = (value: number) => Math.max(-180, Math.min(180, value));
  return {
    type: "mercator",
    fit: [
      [clampLon(lon.min - padX), south],
      [clampLon(lon.max + padX), north],
    ],
  };
}

/** The latitudes a Mercator view may reach, margin and all: short of its 85° limit. */
const MERCATOR_BAND = 80;

/** The least and greatest finite values, or undefined for none. */
function extent(values: ArrayLike<number>): { min: number; max: number } | undefined {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < values.length; index++) {
    const value = values[index] ?? Number.NaN;
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return min <= max ? { min, max } : undefined;
}
