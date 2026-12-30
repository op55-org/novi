import { type Json, type ResultSet, typeFamily, valueAt } from "@novi/core";
import type { ChartConfig } from "herceg";
import {
  type ChartDrawing,
  type ColumnSettings,
  chartToSVG,
  columnNamed,
  EMPTY,
  type HercegTable,
  type MarkInfo,
  pairKey,
  pairOf,
  type StoredSettings,
} from "../src/index.ts";
import { MARK } from "../src/table.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import { fieldOf, fieldsOf, heldAs, heldText, type Spec } from "./accounting.ts";
import {
  type AxisSide,
  axisMap,
  type DrawingRead,
  PRECISION,
  type Rect,
  readDrawing,
} from "./drawn.ts";
import { digitsOf, writeDigits } from "./numbers.ts";
import { type Declared, declared, writeInstant, writeNumber } from "./written.ts";

/**
 * Where a chart's marks stand, by the rows they stand for. The suite
 * names the result's values itself, from the result and the settings
 * stored (never from what the drawing wrote), and reads from the drawing:
 * which band of a category or time axis each bar stands in, against the
 * name the axis writes there; the color each row's mark is drawn in; the
 * legend's names against its colors; the rows a set end cuts off, counted
 * by the suite's own arithmetic; and a hidden value axis, read off the
 * same chart drawn with that axis shown.
 */

/**
 * A data mark of a chart: its spec, the table Herceg was handed for it
 * (`handed.ts`), and what the drawing says it draws (which rows it filled
 * in, and what a click on it stands for).
 */
export interface DataMark {
  spec: Spec;
  table: HercegTable;
  info: MarkInfo;
}

/** A result's value of a column at a row: as it is, or null. */
export function rowValue(
  result: ResultSet,
  name: string,
  row: number,
): string | number | boolean | null {
  const data = result.data[result.columns.findIndex((column) => column.name === name)];
  return data === undefined ? null : valueAt(data, row);
}

/**
 * A value as a chart's table keys it: text (`heldAs`), digits, `true` or
 * `false`, or the empty group's key.
 */
export function keyOf(value: string | number | boolean | null): string {
  if (value === null || (typeof value === "number" && Number.isNaN(value))) return EMPTY;
  return heldAs(String(value));
}

/**
 * The column a field of a mark's table stands for: itself, or where it is a
 * field of the mark's own, the declared grouping whose value it holds in
 * every row, but for the mark (`MARK`) that tells a yes or no from a text.
 */
export function columnOf(
  table: HercegTable,
  field: string,
  { dimensions }: Pick<MarkInfo, "dimensions">,
): string {
  if (!field.startsWith(MARK) || !table.has(field)) return field;
  const bare = (value: unknown) =>
    typeof value === "string" && value !== EMPTY && value.startsWith(MARK)
      ? value.slice(MARK.length)
      : value;
  const same = (name: string) => {
    for (let row = 0; row < table.length; row++) {
      if (bare(table.value(field, row)) !== bare(table.value(name, row))) return false;
    }
    return table.length > 0;
  };
  return dimensions.find((name) => table.has(name) && same(name)) ?? field;
}

/** Whether a result has a column. */
export const hasColumn = (result: ResultSet, name: string) =>
  result.columns.some((column) => column.name === name);

/** An object stored under a key, or undefined. */
function objectAt(value: Json | undefined): Record<string, Json> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** The column settings stored, as the suite reads them: titles that are text, displays that are objects. */
function storedColumns(stored: StoredSettings): Record<string, ColumnSettings> {
  const out: Record<string, ColumnSettings> = {};
  for (const [name, value] of Object.entries(objectAt(stored.columns) ?? {})) {
    const entry = objectAt(value);
    if (entry === undefined) continue;
    const own: ColumnSettings = {};
    if (typeof entry.title === "string") own.title = entry.title;
    const display = objectAt(entry.display);
    if (display !== undefined) own.display = display;
    out[name] = own;
  }
  return out;
}

/** The stored value of a grouping, reconstructed from the suite's own keys. */
function savedValue(key: string): string {
  if ([EMPTY, EMPTY + "→", OTHER].includes(key)) return JSON.stringify([null, key.slice(1)]);
  const value = heldText(key) ?? key;
  return value.startsWith("[") ? JSON.stringify([value]) : value;
}

/** A person's title for a series, where the settings stored give one. */
function seriesTitle(stored: StoredSettings, key: string): string | undefined {
  const title = objectAt(objectAt(stored.seriesSettings)?.[key])?.title;
  return typeof title === "string" && title.trim() !== "" ? title : undefined;
}

/**
 * The names a drawing should write for a result's values and measures:
 * a value as its column's display writes it (its title, for a series,
 * where one is stored), the empty group by the column's missing text or
 * "(empty)", a measure by its series' or its column's title, else its
 * display name.
 */
export interface Naming {
  value(field: string, key: string, series?: boolean): string;
  /**
   * A measure's name: its series' title where the series are measures
   * (`series`, the default), its column's title, else its display name.
   */
  measure(name: string, series?: boolean): string;
  /** A number of a field, as its display writes it in full (a tooltip's, a cell's). */
  written(field: string, value: number): string;
  /** An amount written in the field's format, independent of its position. */
  amount(field: string, value: number | string): string;
  /**
   * A pair of a measure and a value of the grouping `series`: its own
   * title, else its measure's name and its value's, joined as Novi joins
   * them ("Revenue, North").
   */
  pair(measure: string, series: string, key: string): string;
}

export function namingOf(result: ResultSet, stored: StoredSettings): Naming {
  const columns = storedColumns(stored);
  const where = { locale: "en-US", timeZone: result.timeZone ?? "UTC" };
  // Each column's display as the suite declares it (`written.ts`), never production's rules.
  const own = new Map<string, Declared>();
  const declaredOf = (field: string): Declared => {
    const known = own.get(field);
    if (known !== undefined) return known;
    const column = columnNamed(result.columns, field);
    const made: Declared = column
      ? declared(column, stored)
      : { format: undefined, missing: undefined, mappings: new Map() };
    own.set(field, made);
    return made;
  };
  const kindOf = (field: string) => {
    const column = columnNamed(result.columns, field);
    const family = column === undefined ? "text" : typeFamily(column.baseType);
    return family === "number" ? "number" : family === "temporal" ? "time" : "category";
  };
  return {
    value(field, key, series = false) {
      const titled = series ? seriesTitle(stored, savedValue(key)) : undefined;
      if (titled !== undefined) return titled;
      if (key === OTHER) return "Other";
      const display = declaredOf(field);
      // The empty group: the column's missing text, or "(empty)".
      if (key === EMPTY) return display.missing ?? "(empty)";
      const kind = kindOf(field);
      if (kind === "category") {
        // A text held with one more private character is written as itself.
        const text = heldText(key);
        return display.mappings.get(text ?? key) ?? text ?? key;
      }
      if (kind === "time") return writeInstant(Number(key), display.format, where.timeZone);
      return writeNumber(Number(key), display.format, where.locale);
    },
    measure(name, series = true) {
      const title = columns[name]?.title?.trim();
      return (
        (series ? seriesTitle(stored, name) : undefined) ??
        (title === undefined || title === "" ? undefined : title) ??
        columnNamed(result.columns, name)?.displayName ??
        name
      );
    },
    pair(measure, series, key) {
      return (
        seriesTitle(stored, pairKey(measure, savedValue(key))) ??
        `${this.measure(measure)}, ${this.value(series, key, true)}`
      );
    },
    written(field, value) {
      // A number carried as digits is written as its digits.
      const digits = digitsOf(result, field, value);
      if (digits !== undefined) return writeDigits(digits, declaredOf(field).format, where.locale);
      return this.amount(field, value);
    },
    amount(field, value) {
      const { format } = declaredOf(field);
      if (typeof value === "string") return writeDigits(value, format, where.locale);
      if (kindOf(field) === "time") return writeInstant(value, format, where.timeZone);
      return writeNumber(value, format, where.locale);
    },
  };
}

/** The field whose values are a mark's series: its series, or the field its colors encode. */
export function seriesField(spec: Spec): string | undefined {
  const series = fieldOf(spec, "series");
  if (series !== undefined) return series;
  const encode = spec.encode;
  if (encode !== null && typeof encode === "object" && "color" in encode) {
    return fieldOf(encode as Spec, "color");
  }
  return undefined;
}

/** The fields whose values a mark draws along its value axis. */
export function valueFields(spec: Spec): string[] {
  return fieldsOf(spec, spec.orient === "y" ? "x" : "y");
}

/** Whether a mark stacks its values. */
export function stacks(spec: Spec): boolean {
  return spec.stack !== undefined && spec.stack !== false && spec.stack !== null;
}

/**
 * The bars a mark stands side by side at each place: one for each value
 * field of each series, one where a series only colors whole bars.
 */
export function slotsOf({ spec, table }: DataMark): number {
  if (stacks(spec)) return 1;
  const series = spec.series === false ? undefined : seriesField(spec);
  let values = 1;
  if (series !== undefined) {
    try {
      values = Math.max(1, new Set(table.categories(series).codes).size);
    } catch {
      values = 1;
    }
  }
  return values * Math.max(1, valueFields(spec).length);
}

/** Where a place's bars may stand: in one of these columns, or apart in a group so wide around it. */
export interface Standing {
  /** The columns it may be in, by their pixels: two where its pixel reads at their edge. */
  columns: { from: number; to: number }[];
  apart: boolean;
  group: number;
}

/**
 * Where unstacked bars along a number or time axis stand where their
 * places crowd, by Herceg's guide ("Marks", Bars: crowded positions) at
 * one device pixel to a CSS pixel, as static exports draw. Places are cut
 * into runs where neighbours stand more than two columns apart; a run is
 * crowded where its group of `slots` bars (80% of the smallest gap beside
 * it, from 2 to 64 pixels) would reach past the midpoint to a neighbour or
 * give a bar under a pixel. A crowded run is drawn in columns a pixel a
 * slot wide, from the first whole pixel at or past `start` to `end`, the
 * plot's edges along the axis; each place stands in the column holding
 * its pixel (one past the last column in the last).
 *
 * `pixels` are read to the tenth of a pixel SVG writes, which does not
 * tell on which side of a column's edge a place within that of it stands,
 * nor whether a run that near the least gap is crowded: both are given
 * then, for what is drawn there to say.
 */
export function crowdedColumn(
  pixels: readonly number[],
  slots: number,
  start: number,
  end: number,
): (pixel: number) => Standing {
  const width = Math.max(1, slots);
  const origin = Math.ceil(start - 1e-6);
  const count = Math.max(1, Math.floor((end - origin) / width + 1e-6));
  const sorted = [...pixels].sort((a, b) => a - b);
  const columnAt = (pixel: number) =>
    Math.min(count - 1, Math.max(0, Math.floor((pixel - origin) / width)));
  // Two pixels read are a tenth nearer or farther than they stand at most.
  const readings = [-PRECISION, 0, PRECISION].map((slack) =>
    runsOf(sorted, slots, slack, (low, high) => ({
      left: origin + columnAt(low) * width,
      right: origin + (columnAt(high) + 1) * width,
    })),
  );
  return (pixel) => {
    const runs = readings.flatMap(
      (reading) => reading.find((one) => one.low - 1e-6 <= pixel && pixel <= one.high + 1e-6) ?? [],
    );
    const crowded = runs.some((run) => run.crowded);
    const columns = new Set([columnAt(pixel - PRECISION / 2), columnAt(pixel + PRECISION / 2)]);
    return {
      columns: crowded
        ? [...columns].map((one) => ({
            from: origin + one * width,
            to: origin + (one + 1) * width,
          }))
        : [],
      apart: runs.some((run) => !run.crowded),
      group: Math.max(0, ...runs.map(({ group }) => group)),
    };
  };
}

/** The runs places are cut into, and whether each is crowded, read with every gap so much wider. */
function runsOf(
  sorted: readonly number[],
  slots: number,
  slack: number,
  columnsOf: (low: number, high: number) => { left: number; right: number },
): { low: number; high: number; group: number; crowded: boolean }[] {
  const width = Math.max(1, slots);
  const runs: { low: number; high: number; group: number; crowded: boolean }[] = [];
  let low = Number.NaN;
  let smallest = Number.POSITIVE_INFINITY;
  const close = (high: number, after: number) => {
    const gap = Math.min(smallest, after);
    const group = Math.max(2, Math.min(64, gap * 0.8));
    const bar = slots > 1 ? (group / slots) * 0.9 : group;
    runs.push({ low, high, group, crowded: !(group <= gap + 1e-9 && bar >= 1 - 1e-9) });
  };
  sorted.forEach((pixel, index) => {
    const previous = sorted[index - 1];
    if (previous === undefined) {
      low = pixel;
      return;
    }
    const between = Math.max(0, pixel - previous + slack);
    if (between > 2 * width) {
      close(previous, between);
      low = pixel;
      smallest = between;
    } else smallest = Math.min(smallest, between);
  });
  const last = sorted[sorted.length - 1];
  if (last !== undefined) close(last, Number.POSITIVE_INFINITY);
  // A run standing apart whose groups would reach the columns of a
  // crowded neighbour is drawn in columns too, as long as any does.
  const reaches = (own: (typeof runs)[number], other: (typeof runs)[number]) => {
    const half = own.group / 2 + PRECISION - slack;
    const { left, right } = columnsOf(other.low, other.high);
    return own.low - half < right - 1e-9 && own.high + half > left + 1e-9;
  };
  for (let changed = true; changed; ) {
    changed = false;
    runs.forEach((run, index) => {
      if (run.crowded) return;
      const before = runs[index - 1];
      const after = runs[index + 1];
      if ((before?.crowded && reaches(run, before)) || (after?.crowded && reaches(run, after))) {
        run.crowded = true;
        changed = true;
      }
    });
  }
  return runs;
}

/**
 * A scale's value as the suite keys it: a category by its text, a pair by
 * its parts as Novi stores them (`pairKey`), as Herceg tells them apart:
 * the category "a, b" is no pair's.
 */
function scaleKey(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value === null) return EMPTY;
  if (typeof value === "object" && "field" in value && "value" in value) {
    const { field, value: part } = value;
    return typeof field === "string"
      ? pairKey(field, part === null ? EMPTY : String(part))
      : undefined;
  }
  return undefined;
}

/**
 * A chart's color scale: its colors by key (`scaleKey`), from a map of
 * categories or a list of entries, and the keys in its order (the legend's).
 */
export function colorScaleOf(options: ChartConfig): { map: Map<string, string>; order: string[] } {
  const scale = options.scales?.color;
  const map = new Map<string, string>();
  const own = scale && "map" in scale && scale.map ? scale.map : {};
  const entries: readonly (readonly [unknown, unknown])[] = Array.isArray(own)
    ? own
    : Object.entries(own);
  for (const [value, color] of entries) {
    const key = scaleKey(value);
    if (key !== undefined && typeof color === "string") map.set(key, color.toLowerCase());
  }
  const domain: readonly unknown[] =
    scale && "domain" in scale && Array.isArray(scale.domain) ? scale.domain : [];
  return { map, order: domain.flatMap((value) => scaleKey(value) ?? []) };
}

/**
 * The color a mark draws a row's value of a field in: its own color, else
 * its series' color in the chart's color scale (a series of the result's
 * values), else the field's. Undefined where the drawing's colors cannot
 * be told from the result: a series of names the chart made.
 */
export function colorOf(
  { spec }: DataMark,
  options: ChartConfig,
  result: ResultSet,
  row: number,
  field: string,
): string | undefined {
  if (typeof spec.color === "string") return spec.color.toLowerCase();
  const { map } = colorScaleOf(options);
  const series = seriesField(spec);
  if (series !== undefined && !hasColumn(result, series)) return undefined;
  if (series === undefined) return map.get(field);
  const key = keyOf(rowValue(result, series, row));
  // A pair of a value field and a series value is looked up by both
  // parts, unless its colors follow its series value.
  return map.get(pairedBy(spec) === "pair" ? pairKey(field, key) : key);
}

/**
 * What a mark's series stand for where it splits several value fields by
 * a series field: each pair (`"pair"`), or, with `encode.color.seriesPart`,
 * the part its colors follow; undefined for other marks.
 */
export function pairedBy(spec: Spec): "pair" | "field" | "series" | undefined {
  if (fieldOf(spec, "series") === undefined || valueFields(spec).length < 2) return undefined;
  const encode = spec.encode;
  const color =
    encode !== null && typeof encode === "object" && "color" in encode
      ? (encode as Spec).color
      : undefined;
  const part =
    color !== null && typeof color === "object" && "seriesPart" in color
      ? (color as Spec).seriesPart
      : undefined;
  return part === "field" || part === "series" ? part : "pair";
}

/** A row's value of a field as a mark draws it: where along the value axis, and in what color. */
export interface Placed {
  row: number;
  field: string;
  /** Its place along the position axis, as the table keys it ("" where the mark has none). */
  at: string;
  value: number;
  /** Where it reaches along the value axis: a bar's or a layer's bottom and top, a point's value at both. */
  low: number;
  high: number;
  color: string | undefined;
}

/**
 * Each row's value of each field a mark draws along its value axis, where
 * the mark places it, by Herceg's rules (its guide "Marks", "Areas and
 * stacks"): a category always has a place, a number or time where it is
 * finite; a stack lays its layers in legend order (fields in the order
 * given, series in the color scale's order), positive values up from zero
 * and negative ones down, and "fill" takes shares of each place's
 * positive total.
 */
export function placedOf(mark: DataMark, options: ChartConfig, result: ResultSet): Placed[] {
  const { spec, table } = mark;
  const horizontal = spec.orient === "y";
  const position = fieldOf(spec, horizontal ? "y" : "x");
  const fields = valueFields(spec).filter((field) => hasColumn(result, field));
  const series = seriesField(spec);
  // `{ offset, groupBy }` is a stack's object form. Pairs that stack stack
  // each value field apart: the suite's own rule, whatever the mark asks.
  const stackOptions =
    spec.stack !== null && typeof spec.stack === "object" ? (spec.stack as Spec) : undefined;
  const fill = spec.stack === "fill" || stackOptions?.offset === "fill";
  const stacked = spec.stack === true || fill || stackOptions !== undefined;
  const paired = pairedBy(spec);
  const apart = stacked && paired !== undefined;
  const point = spec.type === "line" || spec.type === "point";
  const { order } = colorScaleOf(options);
  const kind = (field: string) => {
    try {
      return table.kind(field);
    } catch {
      return undefined;
    }
  };
  const along = position !== undefined && kind(position) !== "category";
  const out: (Placed & { layer: number; stack: string })[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const place = position === undefined ? null : rowValue(result, position, row);
    if (along && !(typeof place === "number" && Number.isFinite(place))) continue;
    fields.forEach((field, index) => {
      const value = rowValue(result, field, row);
      if (typeof value !== "number" || !Number.isFinite(value)) return;
      const key =
        series !== undefined && hasColumn(result, series)
          ? keyOf(rowValue(result, series, row))
          : undefined;
      const layer =
        key === undefined ? index : order.indexOf(paired === "pair" ? pairKey(field, key) : key);
      out.push({
        row,
        field,
        at: position === undefined ? "" : keyOf(place),
        stack: apart ? field : "",
        value,
        low: point ? value : Math.min(0, value),
        high: point ? value : Math.max(0, value),
        color: colorOf(mark, options, result, row, field),
        layer: layer < 0 ? order.length : layer,
      });
    });
  }
  if (!stacked) return out;
  // A stack per place, and per value field where each stacks apart.
  const stackOf = (own: { at: string; stack: string }) => JSON.stringify([own.at, own.stack]);
  const wholes = new Map<string, number>();
  if (fill) {
    for (const own of out) {
      if (own.value > 0) wholes.set(stackOf(own), (wholes.get(stackOf(own)) ?? 0) + own.value);
    }
  }
  const up = new Map<string, number>();
  const down = new Map<string, number>();
  for (const own of [...out].sort((a, b) => a.layer - b.layer || a.row - b.row)) {
    const value = own.value / (fill ? wholes.get(stackOf(own)) || 1 : 1);
    const map = value >= 0 ? up : down;
    const base = map.get(stackOf(own)) ?? 0;
    map.set(stackOf(own), base + value);
    own.low = Math.min(base, base + value);
    own.high = Math.max(base, base + value);
  }
  return out;
}

/**
 * A chart's bars by the place each stands at. Along a category axis,
 * Herceg lays its places in even bands in its order (the axis' domain,
 * else the first table's dictionary of the values its rows hold), and
 * leaves a series' slot empty where a place lacks it: a bar stands at the
 * name the axis writes nearest it where the axis names every place it
 * draws, else in the band whose middle is nearest it. Along a number or
 * time axis, a bar stands at the place nearest it where `pixels` says
 * where each stands; else the bars are split at the widest gaps
 * (`bandsOf`), and take their places in ascending order: rightward, and
 * up the plot. Undefined where the bands cannot be
 * told apart.
 */
export function barsByPlace<B extends Rect>(
  boxes: readonly B[],
  read: DrawingRead,
  mark: DataMark,
  options: ChartConfig,
  keys: ReadonlySet<string>,
  naming: Naming,
  pixels?: ReadonlyMap<string, number>,
  slots = 1,
): Map<string, B[]> | undefined {
  const horizontal = mark.spec.orient === "y";
  const position = fieldOf(mark.spec, horizontal ? "y" : "x") ?? "";
  const { table } = mark;
  const categorical = (() => {
    try {
      return table.kind(position) === "category";
    } catch {
      return false;
    }
  })();
  const middle = (box: B) => (horizontal ? (box.y0 + box.y1) / 2 : (box.x0 + box.x1) / 2);
  const out = new Map<string, B[]>();
  const add = (key: string, box: B) => out.set(key, [...(out.get(key) ?? []), box]);
  const nearest = (centers: readonly { key: string; at: number }[], box: B) =>
    centers.reduce((best, center) =>
      Math.abs(center.at - middle(box)) < Math.abs(best.at - middle(box)) ? center : best,
    ).key;
  if (keys.size === 0) return out;
  if (!categorical) {
    // Where the places stand is known, and they stand apart (wider than
    // the least width of a place's bars twice): each bar stands at the
    // nearest. Closer places share pixels, and are split by gaps.
    const at = [...keys].map((key) => ({ key, at: pixels?.get(key) }));
    const spots = at.flatMap((one) => (one.at === undefined ? [] : [one.at])).sort((a, b) => a - b);
    // Crowded places stand in the columns holding them: each bar at the
    // place whose column it is in, while no column holds two places.
    const plot = read.plots[0];
    const columnOf =
      plot !== undefined && spots.length === keys.size && !stacks(mark.spec)
        ? crowdedColumn(
            spots,
            slots,
            horizontal ? plot.y0 : plot.x0,
            horizontal ? plot.y1 : plot.x1,
          )
        : undefined;
    const standing = at.flatMap(({ key, at: pixel }) =>
      pixel === undefined || columnOf === undefined ? [] : [{ key, pixel, ...columnOf(pixel) }],
    );
    const columns = standing.filter((one) => one.columns.length > 0);
    if (columns.length > 0) {
      // A place at the edge of two may be in either, so neither is another's,
      // nor may it stand apart instead: else what is drawn there is not told
      // apart by place here (`crowdedBars` reads it).
      const taken = columns.flatMap((one) => one.columns.map(({ from }) => from));
      if (new Set(taken).size < taken.length || columns.some((one) => one.apart)) return undefined;
      const centers = standing.filter((one) => one.columns.length === 0);
      for (const box of boxes) {
        const held = columns.find((one) =>
          one.columns.some(({ from, to }) => from < middle(box) && middle(box) < to),
        );
        if (held !== undefined) add(held.key, box);
        else if (centers.length > 0) {
          add(
            nearest(
              centers.map(({ key, pixel }) => ({ key, at: pixel })),
              box,
            ),
            box,
          );
        }
      }
      return out;
    }
    const apart = spots.slice(1).every((spot, index) => spot - (spots[index] ?? 0) >= 4);
    if (at.every((one) => one.at !== undefined) && at.length > 0 && apart) {
      const centers = at.map(({ key, at: pixel }) => ({ key, at: pixel ?? 0 }));
      for (const box of boxes) add(nearest(centers, box), box);
      return out;
    }
    const bands = bandsOf(boxes, horizontal, keys.size);
    if (bands === undefined) return undefined;
    // Bands run down the page; a number or time axis runs up it.
    const ordered = [...keys].sort((a, b) =>
      horizontal ? Number(b) - Number(a) : Number(a) - Number(b),
    );
    bands.forEach((band, index) => {
      for (const box of band) add(ordered[index] ?? "", box);
    });
    return out;
  }
  // The names the axis writes, where it names every place drawn once.
  const named = new Map<string, number[]>();
  for (const label of axisNames(read, horizontal, position, keys, naming)) {
    for (const key of label.keys.length === 1 ? label.keys : []) {
      named.set(key, [...(named.get(key) ?? []), label.at]);
    }
  }
  if ([...keys].every((key) => named.get(key)?.length === 1)) {
    const centers = [...named].map(([key, [at = 0]]) => ({ key, at }));
    for (const box of boxes) add(nearest(centers, box), box);
    return out;
  }
  // Even bands across the plot, in Herceg's order.
  const plot = read.plots[0];
  if (plot === undefined) return undefined;
  const axis = horizontal ? options.y : options.x;
  const places =
    axis !== undefined && "domain" in axis && Array.isArray(axis.domain)
      ? axis.domain.map(String)
      : (() => {
          const { codes, dictionary } = table.categories(position);
          const used = new Set(codes);
          return dictionary.filter((_, code) => used.has(code));
        })();
  const [from, to] = horizontal ? [plot.y0, plot.y1] : [plot.x0, plot.x1];
  const step = (to - from) / Math.max(1, places.length);
  const centers = places.map((key, index) => ({ key, at: from + (index + 0.5) * step }));
  if (centers.length === 0) return undefined;
  for (const box of boxes) add(nearest(centers, box), box);
  return out;
}

/**
 * The names a category axis writes beside the plot, less the legend's:
 * where each stands along the axis, and the places whose name it is (a
 * name cut short with "…" is every place's whose name it starts).
 */
function axisNames(
  read: DrawingRead,
  horizontal: boolean,
  position: string,
  keys: ReadonlySet<string>,
  naming: Naming,
): { at: number; keys: string[] }[] {
  const plot = read.plots[0];
  if (plot === undefined) return [];
  const legend = new Set(read.legend.map((entry) => `${entry.x},${entry.y}`));
  const byName = new Map<string, string[]>();
  for (const key of keys) {
    const name = naming.value(position, key);
    byName.set(name, [...(byName.get(name) ?? []), key]);
  }
  return read.labels
    .filter(
      (label) =>
        !legend.has(`${label.x},${label.y}`) &&
        (horizontal ? label.x <= plot.x0 : label.y >= plot.y1),
    )
    .map((label) => {
      const text = label.text;
      const own = text.endsWith("…")
        ? [...byName].flatMap(([name, each]) => (name.startsWith(text.slice(0, -1)) ? each : []))
        : (byName.get(text) ?? []);
      return { at: horizontal ? label.y : label.x, keys: own };
    })
    .filter((label) => label.keys.length > 0);
}

/**
 * Boxes grouped into `count` bands along the axis across them: split at
 * the widest gaps between one box's end and the next one's start, which
 * are the gaps between bands (bars of one band stack, or stand side by
 * side a few pixels apart). In the axis' order; undefined where there are
 * fewer gaps than bands need.
 */
export function bandsOf<B extends Rect>(
  boxes: readonly B[],
  horizontal: boolean,
  count: number,
): B[][] | undefined {
  const from = (box: B) => (horizontal ? box.y0 : box.x0);
  const to = (box: B) => (horizontal ? box.y1 : box.x1);
  const sorted = [...boxes].sort((a, b) => from(a) - from(b) || to(a) - to(b));
  if (count === 0 || sorted.length < count) return undefined;
  const gaps: { at: number; width: number }[] = [];
  let end = Number.NEGATIVE_INFINITY;
  sorted.forEach((box, index) => {
    if (index > 0) gaps.push({ at: index, width: from(box) - end });
    end = Math.max(end, to(box));
  });
  const cuts = gaps
    .sort((a, b) => b.width - a.width)
    .slice(0, count - 1)
    .filter((gap) => gap.width > 0.6)
    .map((gap) => gap.at)
    .sort((a, b) => a - b);
  if (cuts.length !== count - 1) return undefined;
  const bands: B[][] = [];
  let start = 0;
  for (const cut of [...cuts, sorted.length]) {
    bands.push(sorted.slice(start, cut));
    start = cut;
  }
  return bands;
}

/**
 * Faults of a chart's legend: each entry's name against the series drawn
 * in its swatch's color, named as the result and the settings stored name
 * it. An entry of a color no series is drawn in is a legend of something
 * else (bubbles' sizes), and a series of names the chart made is not
 * named from the result: neither is read.
 */
export function legendFaults(
  read: DrawingRead,
  drawing: ChartDrawing,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
): string[] {
  const measures = new Set(marks.flatMap(({ spec }) => valueFields(spec)));
  const fields = marks.map(({ spec }) => seriesField(spec) ?? fieldOf(spec, "category"));
  const field = fields.find((each) => each !== undefined);
  const faults: string[] = [];
  for (const entry of read.legend) {
    const fill = entry.fill.toLowerCase();
    const series = drawing.series.filter((each) => each.color.toLowerCase() === fill);
    if (series.length !== 1 || series[0] === undefined) continue;
    const { key } = series[0];
    // A pair is named by its value field and its series value.
    const pair = pairOf(key);
    const expected =
      pair !== undefined && field !== undefined && hasColumn(result, field)
        ? naming.pair(pair.measure, field, pair.value)
        : measures.has(key) && hasColumn(result, key)
          ? naming.measure(key)
          : field !== undefined && hasColumn(result, field)
            ? naming.value(field, key, true)
            : undefined;
    if (expected === undefined) continue;
    const shown = entry.text;
    const fits = shown.endsWith("…") ? expected.startsWith(shown.slice(0, -1)) : shown === expected;
    if (!fits) {
      faults.push(`its legend names ${fill} “${shown}”; that color's series is “${expected}”`);
    }
  }
  return faults;
}

/**
 * Faults of the rows a chart says a set end cuts off, against the suite's
 * own count: each row's reach along the value axis (`placedOf`), past the
 * ends set for the axis, and a gauge's value past its dial's ends. A chart
 * says what it cuts off, and nothing it does not.
 */
export function cutFaults(
  drawing: ChartDrawing,
  marks: readonly DataMark[],
  result: ResultSet,
): string[] {
  const declared = (drawing.issues ?? [])
    .filter((issue) => issue.reason === "cut-off")
    .reduce((sum, issue) => sum + issue.rows, 0);
  let counted = 0;
  for (const { spec } of marks) {
    if (spec.type !== "gauge") continue;
    const field = fieldOf(spec, "value");
    const value = field === undefined ? null : rowValue(result, field, 0);
    const min = typeof spec.min === "number" ? spec.min : 0;
    const max = typeof spec.max === "number" ? spec.max : 100;
    // An endless value is drawn at the dial's end it passes.
    if (typeof value === "number" && !Number.isNaN(value) && past(value, value, min, max)) {
      counted++;
    }
  }
  const along = marks.filter(
    ({ spec }) =>
      ["bar", "line", "area", "point"].includes(String(spec.type)) &&
      (spec.axis === undefined || spec.axis === "left"),
  );
  const horizontal = along.some(({ spec }) => spec.orient === "y");
  const axis = horizontal ? drawing.options.x : drawing.options.y;
  const domain = axis !== undefined && "domain" in axis ? axis.domain : undefined;
  if (Array.isArray(domain) && typeof domain[0] === "number" && typeof domain[1] === "number") {
    const [from, to] = [Math.min(domain[0], domain[1]), Math.max(domain[0], domain[1])];
    // A row counts once, however many of its fields pass.
    const rows = new Set<number>();
    for (const mark of along) {
      for (const own of placedOf(mark, drawing.options, result)) {
        if (past(own.low, own.high, from, to)) rows.add(own.row);
      }
    }
    counted += rows.size;
  }
  if (counted === declared) return [];
  return [
    `its issues say ${declared} ${declared === 1 ? "row is" : "rows are"} cut off; its ends cut off ${counted}`,
  ];
}

/** Whether a reach passes ends, beyond a hair of their span. */
function past(low: number, high: number, from: number, to: number): boolean {
  const slack = Math.abs(to - from) * 1e-9;
  return low < from - slack || high > to + slack;
}

/**
 * A chart read with its hidden value axes read another way: each from the
 * same chart drawn with that axis shown, the value at a pixel taken from
 * the shown axis' ticks across the plot each draws. The one shown is as
 * much larger as its axis takes, so its plot is as large as the hidden
 * one's: the names under a plot turn, and its scale ends, by its size. A
 * mark's place across its plot then reads the same value in both; a chart
 * that drew other values when its axis is hidden is read as drawing them.
 */
export function withHiddenAxesRead(
  drawing: ChartDrawing,
  read: DrawingRead,
  size: { width: number; height: number },
): DrawingRead {
  const { options } = drawing;
  const hidden = (axis: { show?: unknown } | undefined) => axis?.show === false;
  const keys = (["x", "y"] as const).filter((key) => hidden(options[key]));
  if (keys.length === 0) return read;
  const shownOptions: ChartConfig = {
    ...options,
    ...(hidden(options.x) ? { x: { ...options.x, show: true } } : {}),
    ...(hidden(options.y) ? { y: { ...options.y, show: true } } : {}),
  };
  const plot = read.plots[0];
  const larger = { ...size };
  const drawnShown = () => readDrawing(chartToSVG({ ...drawing, options: shownOptions }, larger));
  let shown = drawnShown();
  // Its width first, by which its names turn, and with them its height.
  for (const [side, from, to] of [
    ["width", "x0", "x1"],
    ["height", "y0", "y1"],
  ] as const) {
    const own = shown.plots[0];
    if (plot === undefined || own === undefined) return read;
    const less = plot[to] - plot[from] - (own[to] - own[from]);
    if (less === 0) continue;
    larger[side] += less;
    shown = drawnShown();
  }
  const shownPlot = shown.plots[0];
  if (plot === undefined || shownPlot === undefined) return read;
  const sides = new Set<AxisSide>(keys.map((key) => (key === "x" ? "x" : "left")));
  return {
    ...read,
    hidden: (side, log) => {
      if (!sides.has(side)) return undefined;
      const own = axisMap(shown, side, log);
      if (own === undefined) return undefined;
      return side === "x"
        ? (pixel) =>
            own(
              shownPlot.x0 +
                ((pixel - plot.x0) * (shownPlot.x1 - shownPlot.x0)) / (plot.x1 - plot.x0),
            )
        : (pixel) =>
            own(
              shownPlot.y0 +
                ((pixel - plot.y0) * (shownPlot.y1 - shownPlot.y0)) / (plot.y1 - plot.y0),
            );
    },
  };
}

/**
 * The roles of a waterfall's steps, along the result's rows in their
 * order, by the suite's own reading: of a column of the result where the
 * mark reads one, else as Novi's settings stored say (the first step a
 * starting balance with `opening`, the last a closing balance at its own
 * amount with `closing: "last"`, or the total so far where it has none,
 * every other step relative), with a total the mark adds at the
 * end unless `closing` is "last" or "none". A row with no time or number
 * for its step has no step, and no role.
 */
export function waterfallRoles(
  spec: Spec,
  result: ResultSet,
  stored: StoredSettings,
): { roles: (string | undefined)[]; added: boolean } {
  const x = fieldOf(spec, "x");
  const measure = fieldOf(spec, "measure");
  const closing = typeof stored.closing === "string" ? stored.closing : "added";
  const column = x === undefined ? undefined : columnNamed(result.columns, x);
  const family = column === undefined ? "text" : typeFamily(column.baseType);
  const named = family !== "number" && family !== "temporal";
  const steps: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    if (named || (x !== undefined && rowValue(result, x, row) !== null)) steps.push(row);
  }
  const first = steps[0];
  const last = steps.at(-1);
  const roles: (string | undefined)[] = Array.from({ length: result.rowCount }, () => undefined);
  for (const row of steps) {
    if (measure !== undefined && hasColumn(result, measure)) {
      const value = rowValue(result, measure, row);
      roles[row] = value === null ? undefined : String(value);
    } else if (measure === undefined) roles[row] = "relative";
    // The last step as the closing balance stands at its own amount; with
    // none it is the total so far.
    else if (closing === "last" && row === last)
      roles[row] = finiteAmount(spec, result, row) ? "absolute" : "total";
    else if (stored.opening === true && row === first) roles[row] = "absolute";
    else roles[row] = "relative";
  }
  const added = measure !== undefined && !hasColumn(result, measure) && closing === "added";
  return { roles, added };
}

/** Whether a row holds a finite amount for a mark's value field, as the result carries it. */
function finiteAmount(spec: Spec, result: ResultSet, row: number): boolean {
  const y = fieldOf(spec, "y");
  const value = y === undefined ? null : rowValue(result, y, row);
  return value !== null && typeof value !== "boolean" && Number.isFinite(Number(value));
}
