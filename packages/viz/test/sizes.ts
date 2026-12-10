import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import type { ChartDrawing, SettingsPanel, StoredSettings } from "../src/index.ts";
import { fieldOf, specOf } from "./accounting.ts";
import { beyond, type Rect, readDrawing } from "./drawn.ts";
import { handed } from "./handed.ts";
import { keyOf, namingOf, pairedBy, rowValue, seriesField, valueFields } from "./placed.ts";
import { keysInOrder } from "./texts.ts";

/**
 * A chart drawn small: at a phone's width, less the page's gutters, and
 * in the smallest dashboard card. There, as at any size, every series is
 * named (in a legend, its names wrapped or cut short with "…"), nothing is
 * drawn past the plot's edges, and no word is written over another.
 *
 * What a series is called is the suite's own: the name the result's
 * values and the settings stored give it (`namingOf`), a pair by its
 * measure and its value (by its value alone where its colors follow it,
 * by its measure where they follow that), never the chart's own list;
 * bars colored by their own place are named by the axis. A word's extent is
 * estimated from its length and size (half its size for each character,
 * a narrow estimate), so only words that surely cover one another fail.
 */

/** A phone's width less the page's gutters, and the smallest dashboard card's drawing. */
export const SMALL = [
  { name: "a phone", width: 343, height: 260 },
  { name: "the smallest card", width: 240, height: 160 },
] as const;

/** Whether a visualization takes series: its panel sets something for each. */
export function takesSeries(panel: SettingsPanel): boolean {
  return panel.sections.some((section) =>
    section.controls.some((control) => control.kind === "per-series"),
  );
}

/** Visualizations whose parts are named where they are drawn, not in a legend, and how. */
export const NAMED_IN_PLACE: Readonly<Record<string, string>> = {
  funnel: "Each step's name stands beside its bar.",
  treemap: "Each group's name is written in its rectangle where it fits.",
  sunburst: "Each group's name is written in its ring where it fits.",
  sankey: "Each node's name stands beside it.",
};

/** A fault of charts drawn small that is not mended yet: its words, where, and why it is left. */
export interface SmallFault {
  name: string;
  reason: string;
  visualizations: readonly string[];
  fault: RegExp;
}

/** Faults found drawing small, left to the charts with why; each fails once nothing shows it. */
export const KNOWN_SMALL: readonly SmallFault[] = [
  {
    name: "a chart in the smallest card keeps room for its plot beside a long legend",
    reason:
      "A row chart of eight pairs in a 240 by 160 card gives its legend eight lines and leaves the plot a few pixels, so its category names are written over one another. Finding 13 asks that where a card is too small for both, the chart says what it chose and shows it; that is the charts'.",
    visualizations: ["row"],
    fault: /^“.+” is written over “.+”$/,
  },
  {
    name: "an axis of whole numbers writes no more ticks than fit",
    reason:
      "A scatter's axis of whole numbers asks Herceg for a tick at every one (`ticks: { every: 1 }`), so an axis from 17 to 34 in a 160-pixel card writes eighteen numbers six pixels apart, over one another. Fewer ticks where room is short is the charts'.",
    visualizations: ["scatter"],
    fault: /^“\d+” is written over “\d+”$/,
  },
];

/** Faults of a chart drawn at a small size. */
export function smallFaults(
  id: string,
  drawing: ChartDrawing,
  result: ResultSet,
  stored: StoredSettings,
  size: { width: number; height: number },
): string[] {
  const read = readDrawing(renderToSVG({ ...drawing.options, ...size }));
  const faults: string[] = [];
  // Every series named.
  if (NAMED_IN_PLACE[id] === undefined) {
    const names = seriesNames(drawing, result, stored);
    const written = [
      ...read.legend.map((entry) => entry.text),
      ...read.labels.map((entry) => entry.text),
      ...read.writings.filter((writing) => writing.plot === undefined).map((one) => one.text),
    ];
    const unnamed = names.filter(
      (name) =>
        !written.some(
          (text) =>
            text === name || (text.endsWith("…") && name.startsWith(text.slice(0, -1).trimEnd())),
        ),
    );
    if (names.length > 1 && unnamed.length > 0) {
      faults.push(`${unnamed.length} of ${names.length} series are named nowhere (${unnamed[0]})`);
    }
  }
  // Nothing past the plot's edges, but where an end set for an axis cuts it off.
  const cutOff = (drawing.issues ?? []).some((issue) => issue.reason === "cut-off");
  // Bars, where it draws bars, and points by their centers (a glyph may reach over the edge).
  const bars = drawing.options.marks.some((mark) =>
    ["bar", "histogram"].includes(String(specOf(mark)?.type)),
  );
  const marks: { rect: Rect; plot: Rect }[] = [
    ...(bars ? read.boxes : [])
      .filter((box) => box.x1 - box.x0 > 0.05 && box.y1 - box.y0 > 0.05)
      .map((box) => ({ rect: box, plot: box.plot })),
    // A map's countries are shapes the reading may take for glyphs: its points are not read.
    ...(drawing.options.marks.some((mark) => specOf(mark)?.type === "geoshape")
      ? []
      : read.glyphs
    ).map((glyph) => ({
      rect: { x0: glyph.x, x1: glyph.x, y0: glyph.y, y1: glyph.y },
      plot: glyph.plot,
    })),
  ];
  const past = marks.filter(({ rect, plot }) => beyond(rect, plot) > 0);
  if (past.length > 0 && !cutOff)
    faults.push(`${past.length} marks are drawn past the plot's edge`);
  // No word over another.
  const words = read.writings
    .filter((writing) => !writing.turned && writing.text.trim() !== "")
    .map((writing) => ({ text: writing.text, box: extentOf(writing) }));
  for (const [index, one] of words.entries()) {
    const other = words.slice(index + 1).find(({ box }) => overlapBy(box, one.box, 2));
    if (other !== undefined) {
      faults.push(`“${one.text}” is written over “${other.text}”`);
      break;
    }
  }
  return faults;
}

/** The names of a chart's series, the suite's own: of each data mark's series, measures, or pairs. */
function seriesNames(drawing: ChartDrawing, result: ResultSet, stored: StoredSettings): string[] {
  const naming = namingOf(result, stored);
  const has = (field: string) => result.columns.some((column) => column.name === field);
  const names = new Set<string>();
  for (const mark of drawing.options.marks) {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    if (spec === undefined || id === undefined || drawing.marks[id] === undefined) continue;
    if (handed(mark) === undefined) continue;
    const series = seriesField(spec);
    const fields = valueFields(spec).filter(has);
    // Bars colored by their own place are named by the axis.
    const place = spec.orient === "y" ? fieldOf(spec, "y") : fieldOf(spec, "x");
    if (series !== undefined && series === place) continue;
    const paired = pairedBy(spec);
    const drawn = (field: string, key: string) =>
      series === undefined
        ? true
        : [...Array(result.rowCount).keys()].some((row) => {
            const value = rowValue(result, field, row);
            return (
              keyOf(rowValue(result, series, row)) === key &&
              typeof value === "number" &&
              Number.isFinite(value)
            );
          });
    if (series !== undefined && has(series) && paired === "field") {
      // Pairs colored by their measure are named by it.
      for (const field of fields) names.add(naming.measure(field));
    } else if (series !== undefined && has(series) && paired === "pair") {
      for (const field of fields) {
        for (const key of keysInOrder(result, series)) {
          if (drawn(field, key)) {
            names.add(`${naming.measure(field)}, ${naming.value(series, key, true)}`);
          }
        }
      }
    } else if (series !== undefined && has(series)) {
      for (const key of keysInOrder(result, series)) {
        if (fields.some((field) => drawn(field, key)) || fields.length === 0) {
          names.add(naming.value(series, key, true));
        }
      }
    } else if (fields.length > 1) {
      for (const field of fields) names.add(naming.measure(field));
    }
  }
  return [...names];
}

/** A word's extent, estimated from its length and size, about where it is written. */
function extentOf(writing: {
  text: string;
  x: number;
  y: number;
  anchor: string;
  size: number;
}): Rect {
  const width = writing.text.length * writing.size * 0.5;
  const x0 =
    writing.anchor === "middle"
      ? writing.x - width / 2
      : writing.anchor === "end"
        ? writing.x - width
        : writing.x;
  return { x0, x1: x0 + width, y0: writing.y - writing.size * 0.7, y1: writing.y };
}

/** Whether two extents share more than `by` pixels each way. */
function overlapBy(a: Rect, b: Rect, by: number): boolean {
  const width = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const height = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return width > by && height > by;
}
