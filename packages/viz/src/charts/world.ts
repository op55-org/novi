import {
  type ChartConfig,
  type FeatureCollection,
  fromGeoJSON,
  geoshape,
  type Schema,
  type Table,
} from "herceg";
import world from "../maps/world.json" with { type: "json" };
import { type Appearance, chromeColors } from "../theme.ts";

/**
 * The world charts on a map stand on: its countries' outlines (Natural
 * Earth's 1:110m, public domain), and the view of a part of it.
 */

/** The countries' outlines, each with its `name`. */
export const WORLD = world as FeatureCollection;

let countries: Table<Schema> | undefined;

/** The world's countries, read once: each one's `name` and its shape, `geometry`. */
export function worldTable(): Table<Schema> {
  countries ??= fromGeoJSON(WORLD);
  return countries;
}

/**
 * The countries as the ground of a map: a mark that stands for no row of the
 * result. The pointer names the country under it unless `inspect` is false.
 */
export const outlines = (theme: Appearance, { inspect = true }: { inspect?: boolean } = {}) =>
  geoshape(worldTable(), {
    id: "countries",
    labelField: "name",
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
