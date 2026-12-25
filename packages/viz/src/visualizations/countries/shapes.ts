import type { GeoJsonGeometry } from "herceg";
import { type Extent, extent, WORLD } from "../../charts/world.ts";
import { type Country, countryOf } from "../../maps/countries.ts";

/**
 * Where the countries are: each one's outline, and the part of the earth
 * its main land takes. A country with no outline among the world's, or one
 * too small to see at the drawing's size, is a dot where it stands, or
 * beside it where another country's dot would hide one of the two.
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

/** CSS pixels from the middle of a dot or of a small outline no other dot reaches into: as much of it stays clear as is seen at least. */
const CLEAR = DOT + LEAST / 2;

/** A place on the earth, in degrees. */
interface Point {
  north: number;
  east: number;
}

/** How much shorter than one of latitude a degree of longitude is drawn: it narrows towards the poles. */
const narrowing = (north: number): number => Math.max(0.2, Math.cos(north * DEGREE));

/** How far two places near each other are apart, in degrees of latitude. */
const apart = (a: Point, b: Point): number =>
  Math.hypot(a.north - b.north, (a.east - b.east) * narrowing(a.north));

/**
 * The shapes of some countries where a CSS pixel is `pixel` degrees: each
 * one's outline, or a dot. A dot that would hide another, or an outline
 * hardly larger than a dot, stands as near its place as leaves both clear,
 * a dot's width off at most; the first countries keep their places. One
 * with no such place has no shape.
 */
export function shapesOf(
  countries: readonly Country[],
  pixel: number,
): Map<Country, { shape: GeoJsonGeometry; dot: boolean }> {
  const shapes = new Map<Country, { shape: GeoJsonGeometry; dot: boolean }>();
  const taken: Point[] = [];
  const dots: { country: Country; at: Point }[] = [];
  for (const country of countries) {
    const place = placeOf(country);
    if (place === undefined) continue;
    const { latitude, longitude } = place;
    const at = {
      north: (latitude.min + latitude.max) / 2,
      east: (longitude.min + longitude.max) / 2,
    };
    // Both ways, in pixels as a dot is drawn.
    const size = Math.max(latitude.max - latitude.min, longitude.max - longitude.min) / pixel;
    if (size < LEAST) {
      dots.push({ country, at });
      continue;
    }
    if (size < 2 * CLEAR) taken.push(at);
    const coordinates = outlines().get(country);
    if (coordinates)
      shapes.set(country, { shape: { type: "MultiPolygon", coordinates }, dot: false });
  }
  for (const { country, at } of dots) {
    const free = freePlace(at, taken, pixel);
    if (free === undefined) continue;
    taken.push(free);
    shapes.set(country, { shape: dotAt(free, pixel), dot: true });
  }
  return shapes;
}

/** The place nearest `at` clear of every one taken, at most a dot's width off; undefined where none is. */
function freePlace(at: Point, taken: readonly Point[], pixel: number): Point | undefined {
  const reach = 2 * DOT * pixel;
  const near = taken.filter((other) => apart(at, other) < CLEAR * pixel + reach);
  const clearOf = (point: Point) => Math.min(...near.map((other) => apart(point, other)));
  for (let off = 0; off <= 2 * DOT; off += 0.5) {
    const [best] = around(at, off * pixel)
      .map((point) => ({ point, clear: clearOf(point) }))
      .sort((a, b) => b.clear - a.clear);
    if (best !== undefined && best.clear >= CLEAR * pixel) return best.point;
  }
  return undefined;
}

/** The corners of a dot of a radius, in degrees of latitude, about a place. */
const around = ({ north, east }: Point, radius: number): Point[] =>
  Array.from({ length: CORNERS }, (_, index) => {
    const turn = (2 * Math.PI * index) / CORNERS;
    return {
      north: north + radius * Math.sin(turn),
      east: east + (radius * Math.cos(turn)) / narrowing(north),
    };
  });

function dotAt(at: Point, pixel: number): GeoJsonGeometry {
  const ring = around(at, DOT * pixel).map(({ north, east }) => [east, north]);
  return { type: "Polygon", coordinates: [[...ring, ...ring.slice(0, 1)]] };
}
