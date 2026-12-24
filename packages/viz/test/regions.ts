import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { outlines } from "../src/charts/world.ts";
import { type ChartDrawing, columnNamed } from "../src/index.ts";
import { countryOf } from "../src/maps/countries.ts";
import { fieldOf, specOf } from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { apart, COLOR_SLACK, rampAt, rgb } from "./cells.ts";
import { readDrawing } from "./drawn.ts";
import { rowSum } from "./numbers.ts";
import { decoded } from "./omissions.ts";
import { type DataMark, keyOf, type Naming, rowValue } from "./placed.ts";

/**
 * A map's regions, read from the SVG Herceg draws with its tooltips as
 * titles: each country the result names has one region, under the name a
 * row gives it, with its rows' number (their sum where it adds up, else its
 * last row's), in the color that number takes on the scale, or the
 * ground's color where it has none; and it stands where that country does,
 * its outline drawn as the ground's is under it, or a dot of a few pixels.
 */

/** One shape an SVG draws. */
interface Shape {
  d: string;
  fill: string;
}

/** The painted shapes of an SVG, and the titled ones (`Shape` under them) by their titles. */
function shapesOf(svg: string): { painted: Shape[]; titled: { title: string; d: string }[] } {
  const painted: Shape[] = [];
  const titled: { title: string; d: string }[] = [];
  for (const [, own = "", , title] of svg.matchAll(
    /<path ([^>]*?)(\/>|><title>([^<]*)<\/title><\/path>)/g,
  )) {
    const d = /(?:^| )d="([^"]*)"/.exec(own)?.[1] ?? "";
    if (title !== undefined) titled.push({ title: decoded(title), d });
    else painted.push({ d, fill: /(?:^| )fill="([^"]*)"/.exec(own)?.[1] ?? "" });
  }
  return { painted, titled };
}

/** The pixels a path reaches across and down. */
function extentOf(d: string): { wide: number; high: number } {
  const numbers = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const side = (from: number) => {
    const own = numbers.filter((_, index) => index % 2 === from);
    return Math.max(...own) - Math.min(...own);
  };
  return { wide: side(0), high: side(1) };
}

/** Pixels a dot takes at most, across or down. */
const DOT = 8;

/** What a country's region is to say and show. */
interface Expected {
  /** The names its rows give it, one of which it is drawn under. */
  names: string[];
  value: string;
  number: number | undefined;
}

/** Each country the result names, by its name in the shared table (`maps/countries.ts`). */
function expectedOf(
  result: ResultSet,
  { place, color }: { place: string; color: string },
  naming: Naming,
): Map<string, Expected> {
  const rows = new Map<string, number[]>();
  for (let row = 0; row < result.rowCount; row++) {
    const text = rowValue(result, place, row);
    const country = text === null ? undefined : countryOf(String(text));
    const value = Number(rowValue(result, color, row) ?? 0);
    if (country === undefined || !Number.isFinite(value)) continue;
    rows.set(country.name, [...(rows.get(country.name) ?? []), row]);
  }
  const column = columnNamed(result.columns, color);
  const summed = column !== undefined && addsUp(column);
  const none = naming.value(color, keyOf(null));
  return new Map(
    [...rows].map(([name, own]) => {
      const shown = summed ? own : own.slice(-1);
      const held = shown.filter((row) => rowValue(result, color, row) !== null);
      const sum =
        held.length === 0
          ? undefined
          : (rowSum(result, color, held) ??
            held.reduce((total, row) => total + Number(rowValue(result, color, row)), 0));
      return [
        name,
        {
          names: shown.map((row) => naming.value(place, keyOf(rowValue(result, place, row)))),
          value: sum === undefined ? (none === "(empty)" ? "–" : none) : naming.amount(color, sum),
          number: sum === undefined ? undefined : Number(sum),
        },
      ];
    }),
  );
}

/** Faults of a map's regions, against its result. */
export function regionFaults(
  drawing: ChartDrawing,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  size: { width: number; height: number },
): string[] {
  const faults: string[] = [];
  for (const { spec } of marks) {
    const place = fieldOf(spec, "labelField");
    const color = fieldOf(spec, "color");
    if (spec.type !== "geoshape" || place === undefined || color === undefined) continue;
    const options = { ...drawing.options, ...size };
    const svg = renderToSVG(options, { tooltip: "title" });
    const { painted, titled } = shapesOf(svg);
    const expected = expectedOf(result, { place, color }, naming);
    // Where each country with an outline stands: the ground in the same view, titled.
    const data = options.marks.filter((mark) => specOf(mark)?.id !== "countries");
    const ground = shapesOf(
      renderToSVG({ ...options, marks: [outlines("light"), ...data] }, { tooltip: "title" }),
    );
    const standing = new Map(
      ground.titled.flatMap(({ title, d }) =>
        title.startsWith("Region\n") ? [[countryOf(title.slice(7))?.name, d] as const] : [],
      ),
    );
    const grounds = new Set(
      painted.filter(({ d }) => ![...titled].some((one) => one.d === d)).map(({ fill }) => fill),
    );
    const heading = naming.measure(color, false);
    const numbers = [...expected.values()].flatMap(({ number }) =>
      number === undefined ? [] : [number],
    );
    const [lowest, highest] = [Math.min(...numbers), Math.max(...numbers)];
    const at = (value: number) => (spec.colorType === "log" ? Math.log(value) : value);
    const ramp = readDrawing(svg).ramps[0];
    const seen = new Set<string>();
    let astray = 0;
    let recolored = 0;
    for (const { title, d } of titled) {
      const found = [...expected].find(
        ([name, { names, value }]) =>
          !seen.has(name) && names.some((one) => title === `${heading}\n${one}: ${value}`),
      );
      if (found === undefined) {
        faults.push(
          `a region says what no country's rows are (“${title.replaceAll("\n", " / ")}”)`,
        );
        continue;
      }
      const [name, { number }] = found;
      seen.add(name);
      const { wide, high } = extentOf(d);
      if (standing.get(name) !== d && (wide > DOT || high > DOT)) astray++;
      // The last shape painted along the path is the region over its ground.
      const drawn = painted.findLast((shape) => shape.d === d)?.fill ?? "";
      if (number === undefined) {
        if (!grounds.has(drawn)) recolored++;
        continue;
      }
      if (ramp === undefined || lowest === highest) continue;
      const share = (at(number) - at(lowest)) / (at(highest) - at(lowest));
      const wanted = rampAt(ramp, share);
      const own = rgb(drawn);
      if (wanted !== undefined && (own === undefined || apart(own, wanted) > COLOR_SLACK)) {
        recolored++;
      }
    }
    const lost = [...expected.keys()].filter((name) => !seen.has(name));
    if (lost.length > 0) faults.push(`${lost.length} countries have no region (${lost[0]})`);
    if (astray > 0) faults.push(`${astray} regions stand where another country does`);
    if (recolored > 0) {
      faults.push(`${recolored} regions are not drawn in the color their value takes on the scale`);
    }
  }
  return faults;
}
