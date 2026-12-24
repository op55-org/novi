import type { GeoJsonGeometry } from "herceg";
import { type Extent, extent, WORLD } from "../../charts/world.ts";
import { type Country, countryOf } from "../../maps/countries.ts";

/**
 * Where the countries are: each one's outline, and the part of the earth
 * its main land takes. A country with no outline among the world's, or one
 * too small to see at the drawing's size, is a dot where it stands.
 */

type Ring = readonly (readonly number[])[];
type Polygon = readonly Ring[];

let outlined: ReadonlyMap<Country, readonly Polygon[]> | undefined;

/** The outlines of the countries that have one. */
function outlines(): ReadonlyMap<Country, readonly Polygon[]> {
  if (outlined !== undefined) return outlined;
  const found = new Map<Country, readonly Polygon[]>();
  for (const { geometry, properties } of WORLD.features) {
    const country = countryOf(String(properties?.name ?? ""));
    if (country === undefined || geometry === null) continue;
    if (geometry.type === "Polygon") found.set(country, [geometry.coordinates as Polygon]);
    if (geometry.type === "MultiPolygon") found.set(country, geometry.coordinates as Polygon[]);
  }
  outlined = found;
  return found;
}

/** The degrees of latitude and longitude a country's main land lies within. */
export interface Place {
  latitude: Extent;
  longitude: Extent;
}

/** Land this share of a country's largest piece or more counts to where it is: not an island far away. */
const MAIN = 0.25;

const DEGREE = Math.PI / 180;

/** Where a country is: its main land, without what lies far from it (France without French Guiana). */
export function placeOf(country: Country): Place | undefined {
  if (country.at !== undefined) {
    const { latitude, longitude } = country.at;
    return {
      latitude: { min: latitude, max: latitude },
      longitude: { min: longitude, max: longitude },
    };
  }
  const pieces = (outlines().get(country) ?? []).map(([outer = []]) => ({
    ring: outer,
    area: areaOf(outer),
  }));
  const largest = Math.max(0, ...pieces.map(({ area }) => area));
  const points = pieces.filter(({ area }) => area >= largest * MAIN).flatMap(({ ring }) => ring);
  const longitude = extent(points.map(([east]) => east ?? Number.NaN));
  const latitude = extent(points.map(([, north]) => north ?? Number.NaN));
  return latitude === undefined || longitude === undefined ? undefined : { latitude, longitude };
}

/** A ring's area, in square degrees of the equator: enough to compare a country's pieces. */
function areaOf(ring: Ring): number {
  let sum = 0;
  ring.forEach(([east = 0, north = 0], index) => {
    const [nextEast = 0, nextNorth = 0] = ring[(index + 1) % ring.length] ?? [];
    sum += (nextEast - east) * (Math.sin(north * DEGREE) + Math.sin(nextNorth * DEGREE));
  });
  return Math.abs(sum) / (2 * DEGREE);
}

/** Corners of a dot: round at the few pixels it is drawn at. */
const CORNERS = 24;

/** CSS pixels a dot reaches from its middle, and an outline is wide or high at least to be drawn. */
const DOT = 2.5;
const LEAST = 3;

/** Whether a country is drawn as a dot: it has no outline, or one too small to see at `pixel` degrees a pixel. */
export function isDot(country: Country, pixel: number): boolean {
  const place = placeOf(country);
  if (place === undefined) return false;
  const { latitude, longitude } = place;
  const least = LEAST * pixel;
  return latitude.max - latitude.min < least && longitude.max - longitude.min < least;
}

/** A country's shape where a CSS pixel is `pixel` degrees: its outline, or a dot where it stands. */
export function shapeOf(country: Country, pixel: number): GeoJsonGeometry | null {
  if (!isDot(country, pixel)) {
    const polygons = outlines().get(country);
    return polygons === undefined ? null : { type: "MultiPolygon", coordinates: polygons };
  }
  const place = placeOf(country);
  if (place === undefined) return null;
  const north = (place.latitude.min + place.latitude.max) / 2;
  const east = (place.longitude.min + place.longitude.max) / 2;
  const high = DOT * pixel;
  // A degree of longitude narrows towards the poles.
  const wide = high / Math.max(0.2, Math.cos(north * DEGREE));
  const corner = (index: number) => {
    const turn = (2 * Math.PI * (index % CORNERS)) / CORNERS;
    return [east + wide * Math.cos(turn), north + high * Math.sin(turn)];
  };
  return {
    type: "Polygon",
    coordinates: [Array.from({ length: CORNERS + 1 }, (_, index) => corner(index))],
  };
}
