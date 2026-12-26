import { type BaseMap, SERIES_SETTINGS_KEY } from "@novi/core";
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
  MOVABLE_VIEW,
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
  rowDimensions,
} from "../../columns.ts";
import type {
  ChartDrawing,
  SeriesInfo,
  StoredSettings,
  VisualizationImplementation,
} from "../../contracts.ts";
import { IssueList, keptRows, type Needed, rowsMeeting } from "../../issues.ts";
import world from "../../maps/world.json" with { type: "json" };
import { recordByName } from "../../records.ts";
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
import { chromeColors, paletteColor } from "../../theme.ts";

/**
 * A map of points: a point per row at its latitude and longitude, sized by
 * a measure and colored by a grouping, over tiles or the countries (Natural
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
  showBaseMap: boolean;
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
      {
        title: "Display",
        controls: [
          legendControl(),
          { kind: "toggle", key: "showBaseMap", label: "Street map", requires: "baseMap" },
        ],
      },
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
        showBaseMap: reader.boolean("showBaseMap", true),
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
    const overrides = recordByName<string>();
    const titles = recordByName<string>();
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
    const dimensions = rowDimensions(result.columns);
    const points = keptRows(table, rowsMeeting(table, needs, issues), [
      ...dimensions,
      latitude.name,
      longitude.name,
      ...(size ? [size.name] : []),
    ]);

    const lat = extent(points.numbers(latitude.name));
    const longitudes = points.numbers(longitude.name);
    const lon = extent(longitudes);
    const polar = lat && (lat.min < -MERCATOR_BAND || lat.max > MERCATOR_BAND);
    const unavailable = !context.baseMap
      ? "An administrator needs to set up a street map."
      : polar
        ? "Street maps only cover points within 80° of the equator."
        : undefined;
    const source =
      context.mode === "interactive" && settings.showBaseMap && lat && lon && !polar
        ? context.baseMap
        : null;
    const failure = source && context.baseMapFailure;
    const tiles = source && !failure ? streetMap(source) : null;
    // A cluster straddling the date line can still fit in one region.
    // Keep the original extent for the untiled picture.
    const tiledLon =
      tiles && lon && lon.max - lon.min > 270
        ? extent(longitudes.map((x) => (x < 0 ? x + 360 : x)))
        : lon;
    const outlines = () =>
      geoshape(worldTable(), {
        id: "countries",
        labelField: "name",
        stroke: chrome.card,
        strokeWidth: 0.6,
      });
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      fields,
      projection: projectionFor(lat, tiledLon, tiles ? source : null),
      ...tiles,
      legend: legendOption(
        settings.legend,
        series.map((one) => one.label),
        context,
        color ? { issues, column: color.name, rows: result.rowCount } : undefined,
        size ? [{ mark: "points", channel: "size" }] : [],
      ),
      ...(color ? { scales: { color: scale } } : {}),
      marks: [
        ...(tiles ? [] : [outlines()]),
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
      annotations: tiles ? [] : ["countries"],
      ...(unavailable && context.mode === "interactive"
        ? { settingHelp: { showBaseMap: unavailable } }
        : {}),
      ...(tiles
        ? {
            pictureNote: "Pictures use country outlines without the street map.",
            imageOptions({
              basemap: _tiles,
              renderer: _canvas,
              interaction: _zoom,
              ...chart
            }: ChartConfig) {
              return {
                ...chart,
                projection: projectionFor(lat, lon, null),
                marks: [outlines(), ...chart.marks],
              };
            },
          }
        : {}),
      ...(failure
        ? {
            layerNotice:
              failure === "layout"
                ? "The street map needs more room. Expand the chart to see it."
                : "The street map did not load. Ask an administrator to check the tile service and the CORS setting.",
          }
        : {}),
      marks: {
        points: {
          table: points,
          dimensions,
          measures: size ? [size.name] : [],
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** Canvas avoids a second SVG image request with the page's referrer policy in Safari. */
function streetMap({
  version: _version,
  ...basemap
}: BaseMap): Pick<ChartConfig, "basemap" | "renderer" | "interaction"> {
  return {
    basemap: { ...basemap, fitMaxZoom: closestOpening(basemap) },
    renderer: "canvas",
    interaction: MOVABLE_VIEW,
  };
}

/**
 * The closest level a street map opens at, whatever the chart's size:
 * level 12, a town with what surrounds it, or seven doublings short of a
 * deeper service's last level, which the eight a person may zoom in by
 * then reach. Never past the last level the service has.
 */
function closestOpening({ maxZoom = 22 }: Pick<BaseMap, "maxZoom">): number {
  return Math.min(maxZoom, Math.max(12, maxZoom - 7));
}

interface Extent {
  min: number;
  max: number;
}

/**
 * Fit the points drawn. Tiles need Mercator even for a world view.
 * Without them, prefer Equal Earth for the world and near either pole.
 */
function projectionFor(
  lat: Extent | undefined,
  lon: Extent | undefined,
  tiles: BaseMap | null | undefined,
): NonNullable<ChartConfig["projection"]> {
  if (lat === undefined || lon === undefined) return { type: "equal-earth", fit: "world" };
  const width = lon.max - lon.min;
  const height = lat.max - lat.min;
  if (width > 90 || height > 50) return { type: tiles ? "mercator" : "equal-earth", fit: "world" };
  if (tiles) return streetProjection(lat, lon);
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

// Mercator northing in the same units as longitude, 360 per world.
const DEGREE = Math.PI / 180;
const northing = (latitude: number) => Math.asinh(Math.tan(latitude * DEGREE)) / DEGREE;
const latitudeOf = (y: number) => Math.atan(Math.sinh(y * DEGREE)) / DEGREE;

/** Center in the projected plane, the fixed point of the toolbar's zoom. */
function streetProjection(lat: Extent, lon: Extent): NonNullable<ChartConfig["projection"]> {
  const south = northing(lat.min);
  const north = northing(lat.max);
  const x = (lon.min + lon.max) / 2;
  const y = (south + north) / 2;
  // A margin around the points. A box needs a size even for one place:
  // a tile at the deepest level a service can have, so that how close
  // one place opens is always the street map's to say (`closestOpening`).
  const least = 360 / 2 ** 30;
  const halfWidth = Math.max(least / 2, 0.7 * (lon.max - lon.min));
  const halfHeight = Math.max(least / 2, 0.7 * (north - south));
  // Center the cut opposite this region, including points on the date line.
  const wrap = (longitude: number) =>
    longitude > 180 ? longitude - 360 : longitude < -180 ? longitude + 360 : longitude;
  return {
    type: "mercator",
    centralMeridian: wrap(x),
    fit: [
      [wrap(x - halfWidth), latitudeOf(y - halfHeight)],
      [wrap(x + halfWidth), latitudeOf(y + halfHeight)],
    ],
  };
}

/** Beyond the band use country outlines so no point is dropped at Mercator's limit. */
const MERCATOR_BAND = 80;

/** The least and greatest finite values, or undefined for none. */
function extent(values: ArrayLike<number>): Extent | undefined {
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
