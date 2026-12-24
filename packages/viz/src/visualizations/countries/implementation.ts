import { type ChartConfig, fromGeoJSON, geometry, geoshape } from "herceg";
import { partsOf, summedRows } from "../../charts/amounts.ts";
import { baseOptions, requireColumn } from "../../charts/common.ts";
import { type RampScale, rampControl, rampKey, readRamp } from "../../charts/ramp.ts";
import { type Extent, extent, outlines } from "../../charts/world.ts";
import {
  family,
  isAdditive,
  isCountry,
  isDimension,
  isMeasure,
  rowDimensions,
  type VizColumn,
} from "../../columns.ts";
import type { ChartDrawing, VisualizationImplementation, VizContext } from "../../contracts.ts";
import { missingText, valueWriter } from "../../fields.ts";
import { IssueList, rowsMeeting, rowsOf } from "../../issues.ts";
import { type Country, countryOf } from "../../maps/countries.ts";
import {
  type CommonSettings,
  columnsSection,
  readCommon,
  SettingsReader,
  titleSection,
} from "../../settings.ts";
import { isEmptyKey, keyText, MARK } from "../../table.ts";
import { chromeColors } from "../../theme.ts";
import { isDot, placeOf, shapeOf } from "./shapes.ts";

export interface CountriesSettings extends CommonSettings {
  /** The grouping naming the countries, by their names or their codes. */
  country: string | null;
  /** The number each country is colored by. */
  color: string | null;
  colorScale: RampScale;
}

const isName = (column: VizColumn): boolean => isDimension(column) && family(column) === "string";

export const implementation: VisualizationImplementation<CountriesSettings> = {
  panel: {
    sections: [
      {
        title: "Data",
        controls: [
          {
            kind: "column",
            key: "country",
            label: "Country",
            accepts: { role: "dimension", families: ["string"] },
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
      { title: "Display", controls: [rampControl()] },
      titleSection(),
      columnsSection(),
    ],
  },

  resolve(columns, stats, stored) {
    const reader = new SettingsReader(columns, stored, implementation.panel);
    const common = readCommon(reader);
    const country = reader.column(
      "country",
      isName,
      () => (columns.find(isCountry) ?? columns.find(isName))?.name ?? null,
    );
    // Where a country has several rows, a number that adds up, if there is one.
    const color = reader.column("color", isMeasure, () => {
      const measures = columns.filter(isMeasure);
      const alone = rowDimensions(columns).length === 1 && stats.uniqueGroups !== false;
      return ((alone ? undefined : measures.find(isAdditive)) ?? measures[0])?.name ?? null;
    });
    return {
      settings: { ...common, country, color, colorScale: readRamp(reader, stats, color) },
      issues: reader.issues,
    };
  },

  build(input): ChartDrawing {
    const { result, settings, context } = input;
    const country = requireColumn(result.columns, settings.country, "a grouping by country");
    const color = requireColumn(result.columns, settings.color, "a number to color countries by");
    const issues = new IssueList(input);
    const source = input.table;
    // A country with no number is drawn as the ground is; a row that names none, or none known, is not.
    const kept = rowsMeeting(source, [{ column: color.name, need: "finite" }], issues);
    const { codes, dictionary } = source.categories(country.name);
    const known = dictionary.map((key) => (isEmptyKey(key) ? undefined : countryOf(keyText(key))));
    const drawn = new Map<Country, number[]>();
    let nameless = 0;
    let unknown = 0;
    for (let row = 0; row < source.length; row++) {
      if (!kept[row]) continue;
      const key = dictionary[codes[row] ?? -1];
      const own = known[codes[row] ?? -1];
      if (own === undefined) {
        if (key === undefined || isEmptyKey(key)) nameless++;
        else unknown++;
        continue;
      }
      const rows = drawn.get(own);
      if (rows === undefined) drawn.set(own, [row]);
      else rows.push(row);
    }
    issues.add("missing", country.name, nameless);
    issues.add("not-on-map", country.name, unknown);

    // Rows of one country, however each writes it, are summed where their
    // number adds up; otherwise the last is shown, and the others counted.
    const summed = isAdditive(color);
    const shared = [...drawn.values()].some((rows) => rows.length > 1);
    if (!summed && shared) {
      let repeated = 0;
      for (const [own, rows] of drawn) {
        repeated += rows.length - 1;
        drawn.set(own, rows.slice(-1));
      }
      issues.add("repeated", country.name, repeated, { place: [country.name] });
    }
    const view = viewFor([...drawn.keys()]);
    const pixel = 1 / pixelsPerDegree(view, context);
    const shapes = (countries: readonly Country[]) => {
      const { codes, set } = fromGeoJSON({
        type: "FeatureCollection",
        features: countries.map((own) => ({
          type: "Feature",
          geometry: shapeOf(own, pixel),
          properties: null,
        })),
      }).geometries("geometry");
      return { [SHAPE]: geometry(set, Int32Array.from(codes)) };
    };
    // In the result's order, the dots after the outlines, so none is covered.
    const ordered = [...drawn]
      .flatMap(([own, rows]) => rows.map((row) => ({ own, row, dot: isDot(own, pixel) })))
      .sort((a, b) => Number(a.dot) - Number(b.dot) || a.row - b.row);
    const merged = summed && shared;
    const rows = rowsOf(
      source,
      ordered.map(({ row }) => row),
      [country.name, color.name, ...rowDimensions(result.columns)],
      merged ? {} : shapes(ordered.map(({ own }) => own)),
    );
    const parts = merged
      ? partsOf(input, rows, (row) => ordered[row]?.own.name ?? "", color.name)
      : undefined;
    const sums = parts
      ? summedRows(input, rows, [country.name], color, input.fields, {
          parts,
          added: shapes([...new Set(ordered.map(({ own }) => own))]),
        })
      : undefined;
    const data = sums?.table ?? rows;
    const fields = sums?.fields ?? input.fields;
    const members = sums?.members;
    const write = valueWriter(fields, color, context);
    const options: ChartConfig = {
      ...baseOptions(input, settings),
      // A country with no number says so as a table does.
      fields: [
        ...fields,
        { match: color.name, missing: { text: missingText(fields, color.name) ?? "–" } },
      ],
      projection: view,
      ...rampKey(
        context,
        data.numbers(color.name),
        { name: color.name, title: write.label, write: (value) => write.text(value) },
        issues,
        result.rowCount,
      ),
      marks: [
        outlines(context.theme, { inspect: false }),
        geoshape(data, {
          id: "regions",
          geometry: SHAPE,
          labelField: country.name,
          color: color.name,
          ...(settings.colorScale === "log" ? { colorType: "log" as const } : {}),
          stroke: chromeColors(context.theme).card,
          strokeWidth: 0.6,
        }),
      ],
    };
    return {
      kind: "chart",
      options,
      series: [],
      // The outlines are the ground the countries stand on, no row of the result.
      annotations: ["countries"],
      marks: {
        regions: {
          table: data,
          members,
          dimensions: members ? [country.name] : rowDimensions(result.columns),
          measures: [color.name],
          // A country the result writes two ways ("UK", "United Kingdom") is no
          // one value of its column, so a click names none.
          click: (target) => {
            const [row] = target.rows?.().positions ?? [];
            const own = row === undefined ? undefined : members?.[row];
            const names = new Set(own?.map((each) => codes[each]));
            return names.size > 1 ? [] : undefined;
          },
        },
      },
      truncated: result.truncated,
      issues: issues.issues,
    };
  },
};

/** The field holding each country's shape. */
const SHAPE = `${MARK}shape`;

type View = NonNullable<ChartConfig["projection"]>;

/** Degrees the countries of a view of their own lie within at most: a continent. Farther apart, the world is drawn. */
const WIDEST = { latitude: 80, longitude: 100 };

/** Degrees a view shows at least, so one country is seen among its neighbors. */
const LEAST = { latitude: 7, longitude: 12 };

/**
 * The part of the world that shows the main land of some countries, or all
 * of it: areas are true to their size in both, since a map of colored areas
 * is read by them.
 */
function viewFor(countries: readonly Country[]): View {
  const places = countries.map(placeOf).filter((place) => place !== undefined);
  const reach = (side: "latitude" | "longitude"): Extent | undefined => {
    const own = extent(places.flatMap((place) => [place[side].min, place[side].max]));
    if (own === undefined || own.max - own.min > WIDEST[side]) return undefined;
    const span = own.max - own.min;
    const margin = Math.max(span * 0.06, (LEAST[side] - span) / 2);
    return { min: own.min - margin, max: own.max + margin };
  };
  const latitude = reach("latitude");
  const longitude = reach("longitude");
  if (latitude === undefined || longitude === undefined) {
    return { type: "equal-earth", fit: "world" };
  }
  const north = Math.min(89, latitude.max);
  const south = Math.max(-89, latitude.min);
  const sixth = (north - south) / 6;
  return {
    type: "conic-equal-area",
    centralMeridian: (longitude.min + longitude.max) / 2,
    parallels: [south + sixth, north - sixth],
    fit: [
      [Math.max(-180, longitude.min), south],
      [Math.min(180, longitude.max), north],
    ],
  };
}

/** About how many CSS pixels a degree at the view's middle takes. */
function pixelsPerDegree(view: View, { width, height }: Pick<VizContext, "width" | "height">) {
  const box = typeof view === "string" ? undefined : view.fit;
  if (!Array.isArray(box)) return Math.min(width / 360, height / 176);
  const [[west, south], [east, north]] = box as [[number, number], [number, number]];
  const middle = Math.cos((((south + north) / 2) * Math.PI) / 180);
  return Math.min(width / (east - west) / middle, height / (north - south));
}
