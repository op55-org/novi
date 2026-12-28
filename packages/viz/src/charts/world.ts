import {
  type ChartConfig,
  type ColumnInput,
  encodedCategory,
  type FeatureCollection,
  fromGeoJSON,
  geometry,
  geoshape,
  type Schema,
  type Table,
  table,
} from "herceg";
import countries from "../maps/world.json" with { type: "json" };
import { type Appearance, chromeColors } from "../theme.ts";

/**
 * The world charts on a map stand on: its countries' outlines (Natural
 * Earth's 1:110m, public domain), and the view of a part of it.
 */

/** The countries' outlines, each with its `name`. */
export const WORLD = countries as FeatureCollection;

/** The outlines as Herceg reads them, once, and the last table made of them: under one name, nearly always. */
let read: ReturnType<typeof fromGeoJSON> | undefined;
let world: Table<Schema> | undefined;

/** The world's countries, each one's name and its shape, under `own` names. */
function worldTable(own: (name: string) => string): Table<Schema> {
  if (world?.has(own("name"))) return world;
  read ??= fromGeoJSON(WORLD);
  const [names, shapes] = [read.categories("name"), read.geometries("geometry")];
  const columns: Record<string, ColumnInput> = {
    [own("name")]: encodedCategory(Int32Array.from(names.codes), [...names.dictionary]),
    [own("geometry")]: geometry(shapes.set, Int32Array.from(shapes.codes)),
  };
  world = table(columns);
  return world;
}

/**
 * The countries as the ground of a map: a mark that stands for no row of the
 * result, whose fields have names of `ownFields`. The pointer names the
 * country under it unless `inspect` is false.
 */
export const outlines = (
  theme: Appearance,
  own: (name: string) => string,
  { inspect = true }: { inspect?: boolean } = {},
) =>
  geoshape(worldTable(own), {
    id: "countries",
    geometry: own("geometry"),
    labelField: own("name"),
    stroke: chromeColors(theme).card,
    strokeWidth: 0.6,
    // Drawn for looks, under what the map is of.
    description: false,
    ...(inspect ? {} : { inspect }),
  });

/** The least and greatest of some degrees. */
export interface Extent {
  min: number;
  max: number;
}

/** Mercator's limit here: past it, the world is drawn whole, so nothing is dropped. */
export const MERCATOR_BAND = 80;

/** Whether an extent is too wide for a view of its own: the world is drawn whole. */
export const isWorldwide = (lat: Extent, lon: Extent): boolean =>
  lon.max - lon.min > 90 || lat.max - lat.min > 50;

/**
 * The view of what lies within an extent: a margin of a fifth each way, and
 * at least a region's span (12° by 7°), so what is in one country shows the
 * country and its neighbors; the whole world where there is nothing to
 * show, or it lies far apart or near a pole.
 */
export function viewOf(
  lat: Extent | undefined,
  lon: Extent | undefined,
): NonNullable<ChartConfig["projection"]> {
  const whole = { type: "equal-earth", fit: "world" } as const;
  if (lat === undefined || lon === undefined || isWorldwide(lat, lon)) return whole;
  const width = lon.max - lon.min;
  const height = lat.max - lat.min;
  const padX = Math.max(width * 0.2, (12 - width) / 2);
  const padY = Math.max(height * 0.2, (7 - height) / 2);
  const south = lat.min - padY;
  const north = lat.max + padY;
  if (south < -MERCATOR_BAND || north > MERCATOR_BAND) return whole;
  const clampLon = (value: number) => Math.max(-180, Math.min(180, value));
  return {
    type: "mercator",
    fit: [
      [clampLon(lon.min - padX), south],
      [clampLon(lon.max + padX), north],
    ],
  };
}

/** The least and greatest finite values, or undefined for none. */
export function extent(values: ArrayLike<number>): Extent | undefined {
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
