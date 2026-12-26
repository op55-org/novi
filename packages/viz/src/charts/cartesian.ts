import {
  bucketEnd,
  NoviError,
  SERIES_SETTINGS_KEY,
  type SeriesAxis,
  type TimeUnit,
} from "@novi/core";
import {
  area,
  bar,
  type ChartConfig,
  type ChartMark,
  type ColumnInput,
  category,
  encodedCategory,
  type Format,
  line,
  type NamedYAxisOptions,
  text,
  time,
} from "herceg";
import { chosenColor, colorScale, emptyColor, pairColors } from "../colors.ts";
import {
  columnNamed,
  family,
  isAdditive,
  isDimension,
  isMeasure,
  isNumber,
  isTemporal,
  type VizColumn,
} from "../columns.ts";
import type {
  BuildInput,
  ChartDrawing,
  MarkInfo,
  Resolved,
  SeriesInfo,
  SettingIssue,
  StoredSettings,
} from "../contracts.ts";
import { amountsOf, carriedAsDigits, compareDigits, ratio, sumDigits } from "../exact.ts";
import { fieldRules, labelOf } from "../fields.ts";
import { IssueList, keptRows, type Needed, rowsMeeting, rowsOf, tableOf } from "../issues.ts";
import { measureNames, numberedName } from "../names.ts";
import { PAIR_LABEL, pairKey, pairName, pairOf, seriesPair } from "../pairs.ts";
import type { PanelControl, PanelSection, SettingsPanel } from "../panel.ts";
import { ownValue, recordByName } from "../records.ts";
import {
  type AxesSettings,
  axesSection,
  type CommonSettings,
  columnsSection,
  columnTitle,
  type GoalSettings,
  goalControls,
  LEGEND_PLACES,
  type LegendPlace,
  legendControl,
  readAxes,
  readCommon,
  readGoal,
  readSeriesSettings,
  type SeriesSettings,
  SettingsReader,
  seriesSection,
  titleSection,
} from "../settings.ts";
import { oneRowAValue, type ResultStats, statsOf } from "../stats.ts";
import {
  axisGrouping,
  barsAlong,
  covering,
  MAX_SERIES,
  nestedNames,
  ONE_ROW_PER_PLACE,
} from "../suitability.ts";
import { EMPTY, type HercegTable } from "../table.ts";
import { PALETTE_SIZE, paletteColor } from "../theme.ts";
import { endsToTry, firstMeasure, spanOf } from "../variations.ts";
import { boundedDomain, passes, usableBounds } from "./bounds.ts";
import {
  axisTitle,
  baseOptions,
  categoryValues,
  firstTime,
  isSmall,
  legendOption,
  requireColumn,
  timeAxisFormat,
  valueAxisFormat,
  valueNames,
  weekStartOf,
  wholeTicks,
  withMeasureTitles,
  withNames,
  withSeriesTitles,
} from "./common.ts";
import { type GoalAxis, goalOf, reaching } from "./goal.ts";
import { NAME_HEIGHT, namedByField, plotRoom } from "./room.ts";

/**
 * Charts along x and y axes that share their settings and most of their
 * drawing: line, area, bar, row (horizontal bars), and combo (bars and
 * lines on separate axes).
 */
export type CartesianKind = "line" | "area" | "bar" | "row" | "combo";

export type Stack = "none" | "stacked" | "normalized";
export type MissingPeriods = "gap" | "zero" | "connect";

export interface CartesianSettings extends CommonSettings, AxesSettings, GoalSettings {
  /** The grouping along the category or time axis. */
  x: string | null;
  /** The measures drawn. */
  y: string[];
  /** A second grouping, a series per value; with several measures, per pair of measure and value. */
  series: string | null;
  /**
   * With several measures split by a grouping: each pair its own color
   * while the palette has one for each, else each value's color for its
   * pairs, which share its legend entry.
   */
  pairsColoredBy: "pair" | "value";
  stack: Stack;
  /** Periods a time grouping lacks: a gap in the line, zero, or a line across. */
  missing: MissingPeriods;
  curve: "linear" | "monotone" | "step";
  markers: boolean;
  /** Values written on the marks. */
  labels: boolean;
  legend: LegendPlace;
  /** The order of the categories: as the results give them, or by value. */
  sort: "data" | "descending" | "ascending";
  seriesSettings: Record<string, SeriesSettings>;
}

const xCandidate = (column: VizColumn) => isDimension(column) || isTemporal(column);
const yCandidate = (column: VizColumn) => isNumber(column) && !isDimension(column);

/**
 * A chart's settings along an axis, read from what is stored.
 * `seriesDefaults` gives each measure drawn what is not stored for it (a
 * combo's display and axis), saying in `issues` what it could not keep,
 * before the value axis is settled: a measure drawn from zero, as bars or
 * an area, keeps that axis linear. It is told the grouping along the axis.
 */
export function resolveCartesian(
  kind: CartesianKind,
  columns: readonly VizColumn[],
  stats: ResultStats,
  stored: StoredSettings,
  seriesDefaults?: (
    y: readonly string[],
    own: Record<string, SeriesSettings>,
    issues: SettingIssue[],
    x: VizColumn | undefined,
  ) => Record<string, SeriesSettings>,
): Resolved<CartesianSettings> {
  const reader = new SettingsReader(columns, stored, cartesianPanel(kind));
  const common = readCommon(reader);
  const x = reader.column(
    "x",
    xCandidate,
    (free) => axisGrouping(columns.filter(free), stats, kind)?.name ?? null,
  );
  const y = reader.columnList(
    "y",
    yCandidate,
    (free) => {
      const measures = columns.filter((column) => yCandidate(column) && free(column));
      const preferred = measures.filter(isMeasure);
      return (preferred.length > 0 ? preferred : measures).map((column) => column.name);
    },
    kind === "combo" ? 2 : 1,
  );
  const seriesCandidate = (column: VizColumn) => isDimension(column) && !isTemporal(column);
  const series =
    kind === "combo"
      ? null
      : reader.column(
          "series",
          seriesCandidate,
          (free) => {
            if (x === null) return null;
            // Bars of the values inside another grouping take its colors:
            // of one measure, since bars of several need their own colors.
            const nested =
              y.length === 1 && (kind === "bar" || kind === "row")
                ? nestedNames(columns, stats)
                : undefined;
            if (
              nested?.inner.name === x &&
              statsOf(stats, nested.outer.name).distinct <= MAX_SERIES
            ) {
              return nested.outer.name;
            }
            // Split only where the x groupings repeat: one row per x needs no series. Past what is
            // counted of them (`DISTINCT_CAP`), they are taken to repeat: a saved chart's series
            // are drawn by this, so it stays as it is.
            if (statsOf(stats, x).distinct >= stats.rowCount) return null;
            // Where they repeat, a split however many values it has: drawn
            // unsplit, a line zigzags through every row at each x and bars
            // overlap. Past the palette, colors repeat; the picker ranks such
            // charts low.
            return columns.find((column) => seriesCandidate(column) && free(column))?.name ?? null;
          },
          true,
        );
  // Every measure is drawn: split by a grouping, a series for each pair
  // of measure and value.
  const yDrawn = y;
  const xColumn = columnNamed(columns, x);
  const timeX = xColumn !== undefined && isTemporal(xColumn);
  const several = series !== null || yDrawn.length > 1;
  const stacking = series !== null && x !== null && statsOf(stats, x).distinct < stats.rowCount;

  const stackOptions: readonly Stack[] = ["none", "stacked", "normalized"];
  // A stack adds its parts up: only measures that add up stack.
  const unstackable = yDrawn
    .map((name) => columnNamed(columns, name))
    .find((column) => column !== undefined && !isAdditive(column));
  let stack =
    kind === "area" || kind === "bar" || kind === "row"
      ? reader.choice(
          "stack",
          stackOptions,
          kind === "area" && (stacking || yDrawn.length > 1) && !unstackable ? "stacked" : "none",
        )
      : "none";
  if (stack !== "none" && unstackable) {
    reader.issues.push({
      key: "stack",
      column: unstackable.name,
      message:
        kind === "area"
          ? "Stacking adds values up, and {column} does not add up; the values are drawn overlapping."
          : "Stacking adds values up, and {column} does not add up; the values are drawn side by side.",
    });
    stack = "none";
  }
  // Shares of a whole have no meaning for negative values: they stack signed.
  if (stack === "normalized" && yDrawn.some((name) => !nonNegativeStats(stats, name))) {
    reader.issues.push({
      key: "stack",
      message: "Stacking to 100% needs values of zero or more; the values are stacked as they are.",
    });
    stack = "stacked";
  }

  const ownSeries = readSeriesSettings(reader);
  const defaulted = seriesDefaults
    ? seriesDefaults(yDrawn, ownSeries, reader.issues, xColumn)
    : ownSeries;
  // Measures on separate axes where their sizes differ, unless split by a
  // grouping (pairs share one axis) or on a logarithmic axis, which shows
  // sizes far apart by itself.
  const separate = separateAxes(kind, series);
  const seriesSettings = separate
    ? withAxes(yDrawn, defaulted, ownSeries, stats, stored.yScale !== "log")
    : defaulted;
  // An axis holding one measure is named by it, on either side; one
  // holding several by none, and the legend names them.
  const onLeft = separate ? yDrawn.filter((name) => seriesSettings[name]?.axis === "left") : yDrawn;
  const yTitle =
    onLeft.length === 1 && onLeft[0] !== undefined
      ? columnTitle(columns, common.columns, onLeft[0])
      : "";
  const xTitle = xColumn && !timeX ? columnTitle(columns, common.columns, x) : "";
  const axes =
    kind === "row"
      ? readAxes(reader, { xTitle: yTitle, yTitle: "" })
      : readAxes(reader, { xTitle, yTitle });
  if (axes.yScale === "log") {
    // Only the left axis can be logarithmic.
    const displays = new Set(
      onLeft.map((name) => seriesSettings[name]?.display ?? (kind === "combo" ? "line" : kind)),
    );
    // Bars and areas (stacks among them) are drawn from zero, which a
    // logarithmic axis does not have; lines need their values above zero.
    const message =
      kind === "bar" || kind === "row" || displays.has("bar")
        ? "Bars start at zero, which a logarithmic axis cannot show; the axis is linear."
        : kind === "area" || displays.has("area")
          ? "Areas start at zero, which a logarithmic axis cannot show; the axis is linear."
          : onLeft.some((name) => {
                const { min } = statsOf(stats, name);
                return typeof min === "number" && min <= 0;
              })
            ? "A logarithmic axis cannot show values of zero or less; the axis is linear."
            : undefined;
    if (message !== undefined) {
      reader.issues.push({ key: "yScale", message });
      axes.yScale = "linear";
    }
  }
  usableBounds(reader, axes);

  // Split with several measures, a series is a pair of a measure and a
  // value: in its own color while the palette has one for each pair, else
  // in its value's. A pair is named by its parts, never on its own.
  const paired = series !== null && yDrawn.length > 1;
  const valueCount =
    series === null
      ? 0
      : statsOf(stats, series).distinct + (statsOf(stats, series).missing > 0 ? 1 : 0);
  const pairsColoredBy =
    paired && yDrawn.length * valueCount > PALETTE_SIZE ? ("value" as const) : ("pair" as const);
  if (paired) {
    for (const [key, own] of Object.entries(seriesSettings)) {
      const asPair = pairOf(key) !== undefined || yDrawn.includes(key);
      if (pairsColoredBy === "value" && asPair && own.color !== undefined) {
        reader.issues.push({
          key: SERIES_SETTINGS_KEY,
          entry: { name: key, key: "color" },
          message:
            "{setting} could not be used as saved; with this many series, each value's color is shown.",
        });
      }
    }
  }

  const rowsPerSeries =
    series === null
      ? stats.rowCount
      : oneRowAValue(stats, series)
        ? 1
        : stats.rowCount / Math.max(1, statsOf(stats, series).distinct);
  // Dots at each value where they read: up to two dozen values a series; on
  // an area only for one series, or series of one value each, which an area
  // draws as its dot alone. The edges of several areas show their values.
  const dots = rowsPerSeries <= 24 && (kind !== "area" || !several || rowsPerSeries <= 1);
  const bars = stats.rowCount * (series === null ? yDrawn.length : 1);
  const labelsDefault =
    (kind === "bar" || kind === "row") && !several && bars > 0 && bars <= 12 && stack === "none";

  // Values are written at their own height, which in a stack is not where
  // the layer is: a stacked area writes none.
  let labels = reader.boolean("labels", labelsDefault);
  if (labels && kind === "area" && stack !== "none") {
    reader.issues.push({ key: "labels", message: "Values are not written on stacked areas." });
    labels = false;
  }

  const settings: CartesianSettings = {
    ...common,
    ...axes,
    ...readGoal(
      reader,
      yDrawn,
      (name) =>
        measureTitle(
          columns,
          fieldRules(
            columns.filter((column) => column.name === name),
            common.columns,
          ),
          { series, seriesSettings: ownSeries, y: yDrawn },
          name,
        ),
      separate,
    ),
    x,
    y: yDrawn,
    series,
    pairsColoredBy,
    stack,
    missing: reader.choice("missing", ["gap", "zero", "connect"] as const, "gap"),
    curve: reader.choice("curve", ["linear", "monotone", "step"] as const, "linear"),
    markers: reader.boolean("markers", dots),
    labels,
    legend: reader.choice("legend", LEGEND_PLACES, several ? "top" : "none"),
    sort: reader.choice(
      "sort",
      ["data", "descending", "ascending"] as const,
      kind === "row" && !stacking && yDrawn.length === 1 && !timeX ? "descending" : "data",
    ),
    seriesSettings,
  };
  return { settings, issues: reader.issues };
}

/** Whether a column's numbers are all zero or more (none counts). */
function nonNegativeStats(stats: ResultStats, name: string): boolean {
  const { min } = statsOf(stats, name);
  return min === null || typeof min !== "number" || min >= 0;
}

/**
 * The settings a chart along an axis is worth drawing with besides its
 * panel's choices (`VisualizationImplementation.variations`): its value
 * axis' ends and scale, a goal, each stack with each way to treat missing
 * periods, and a combo's measures as bars, areas, and on the right axis.
 */
export function cartesianVariations(
  kind: CartesianKind,
): (columns: readonly VizColumn[], stats: ResultStats) => StoredSettings[] {
  return (columns, stats) => {
    const measure = firstMeasure(columns);
    const span = spanOf(stats, measure);
    const tried: StoredSettings[] = [
      ...endsToTry(span, kind === "line" || kind === "combo"),
      { goal: span?.mid ?? 1 },
    ];
    const second = columns.filter((column) => isNumber(column) && !isDimension(column))[1]?.name;
    if ((kind === "line" || kind === "combo") && second !== undefined) {
      // A goal for a measure on the right axis, among that measure's values.
      tried.push({
        goal: spanOf(stats, second)?.mid ?? 1,
        goalFor: second,
        seriesSettings: { [second]: { axis: "right" } },
      });
    }
    if (kind === "area" || kind === "bar" || kind === "row") {
      for (const stack of ["stacked", "normalized"]) {
        tried.push({ stack, yMin: span?.mid ?? 0 });
        if (kind === "area") {
          for (const missing of ["gap", "zero", "connect"]) tried.push({ stack, missing });
        }
      }
    }
    if (kind === "line" || kind === "combo") {
      tried.push({ missing: "zero", curve: "step" }, { missing: "connect", markers: true });
      const names = columns
        .filter((column) => isNumber(column) && !isDimension(column))
        .map((column) => column.name);
      const [first, second, third, fourth] = names;
      if (second !== undefined && third !== undefined) {
        tried.push({
          seriesSettings: {
            [second]: { axis: "right" },
            [third]: { axis: "own", ...(kind === "combo" ? { display: "area" } : {}) },
            ...(fourth === undefined ? {} : { [fourth]: { axis: "own" } }),
          },
          labels: true,
        });
      }
      if (kind === "combo" && first !== undefined && second !== undefined) {
        tried.push(
          { seriesSettings: { [second]: { display: "area" } } },
          { seriesSettings: { [second]: { display: "bar" } } },
          { seriesSettings: { [second]: { axis: "right" } } },
          { seriesSettings: { [second]: { display: "bar", axis: "right" } } },
          { seriesSettings: { [first]: { display: "line" }, [second]: { display: "area" } } },
        );
      }
    }
    return tried;
  };
}

export function cartesianPanel(kind: CartesianKind): SettingsPanel {
  const data: PanelControl[] = [
    {
      kind: "column",
      key: "x",
      label: kind === "row" ? "Bars for" : "X axis",
      // Bars along single times would have no width to be seen; rows
      // that share a place would be drawn over each other.
      accepts: {
        role: "dimension",
        rowsPlaced: kind === "combo" ? "alone" : "split",
        ...(kind === "bar" || kind === "row" ? { grouped: true } : {}),
      },
      min: 1,
      max: 1,
      owns: [kind === "row" ? "yTitle" : "xTitle"],
    },
    {
      kind: "column",
      key: "y",
      label: kind === "row" ? "Bar length" : "Y axis",
      accepts: { role: "measure", families: ["number"] },
      min: kind === "combo" ? 2 : 1,
      max: 12,
      owns: [kind === "row" ? "xTitle" : "yTitle"],
      apartFrom: ["x"],
    },
  ];
  if (kind !== "combo") {
    data.push({
      kind: "column",
      key: "series",
      label: "Split by",
      accepts: { role: "dimension", families: ["string", "boolean", "number"] },
      min: 0,
      max: 1,
      // Its values are the series: what is set for each is set for them.
      owns: [SERIES_SETTINGS_KEY],
      apartFrom: ["x"],
    });
  }
  const display: PanelControl[] = [];
  if (kind === "area" || kind === "bar" || kind === "row") {
    display.push({
      kind: "choice",
      key: "stack",
      label: "Stacking",
      options: [
        { value: "none", label: kind === "area" ? "Overlapping" : "Side by side" },
        { value: "stacked", label: "Stacked" },
        { value: "normalized", label: "Stacked to 100%" },
      ],
    });
  }
  if (kind === "line" || kind === "area" || kind === "combo") {
    display.push({
      kind: "choice",
      key: "missing",
      label: "Missing periods",
      options: [
        { value: "gap", label: "Leave a gap" },
        { value: "zero", label: "Show as zero" },
        { value: "connect", label: "Connect across" },
      ],
    });
  }
  if (kind === "line" || kind === "combo") {
    display.push({
      kind: "choice",
      key: "curve",
      label: "Line shape",
      options: [
        { value: "linear", label: "Straight" },
        { value: "monotone", label: "Smooth" },
        { value: "step", label: "Steps" },
      ],
    });
  }
  // A dot at each value of a line or an area's edge: a period alone between
  // gaps, which no line or area joins, is a dot like the others.
  if (kind === "line" || kind === "area" || kind === "combo") {
    display.push({ kind: "toggle", key: "markers", label: "Dots at each value" });
  }
  if (kind === "row" || kind === "bar") {
    display.push({
      kind: "choice",
      key: "sort",
      label: "Order",
      options: [
        { value: "data", label: "As in the results" },
        { value: "descending", label: "Largest first" },
        { value: "ascending", label: "Smallest first" },
      ],
    });
  }
  display.push({ kind: "toggle", key: "labels", label: "Show values" });
  // Lines' and a combined chart's measures can read on axes apart.
  display.push(
    legendControl(),
    ...goalControls(kind === "line" || kind === "combo" ? "y" : undefined),
  );
  const sections: PanelSection[] = [
    { title: "Data", controls: data },
    { title: "Display", controls: display },
    axesSection({ yScale: kind === "line" || kind === "combo" }),
    seriesSection({ combo: kind === "combo", axis: kind === "line" }),
    titleSection(),
    columnsSection(),
  ];
  return { sections };
}

// Drawing.

/** How long a step of a unit can be, at most, in milliseconds: a gap is anything longer. */
const LONGEST: Record<TimeUnit, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 25 * 3_600_000,
  week: 7 * 25 * 3_600_000,
  month: 31 * 25 * 3_600_000,
  quarter: 92 * 25 * 3_600_000,
  year: 366 * 25 * 3_600_000,
};

/** Periods filled at most: a result spanning more draws as it is. */
const MAX_FILLED = 20_000;

/** A table a chart draws, and which of its rows it filled in: none of the result's. */
export interface FilledTable {
  table: HercegTable;
  /** 1 for a row filled in where the result has none, 0 for a row of the result. */
  filled: Uint8Array;
}

/**
 * The periods from the first time of `times` to the last, by `unit`; undefined
 * where there is no time, or more than `MAX_FILLED` periods.
 */
function periodsOf(
  times: ArrayLike<number>,
  unit: TimeUnit,
  timeZone: string,
): number[] | undefined {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < times.length; index++) {
    const value = times[index] ?? Number.NaN;
    if (!Number.isFinite(value)) continue;
    first = Math.min(first, value);
    last = Math.max(last, value);
  }
  if (!Number.isFinite(first)) return undefined;
  const periods: number[] = [];
  for (let at = first; at <= last; at = bucketEnd(at, unit, timeZone)) {
    if (periods.length >= MAX_FILLED) return undefined;
    periods.push(at);
  }
  return periods;
}

/**
 * The rows a chart along an axis draws, filled in: at each of `positions`
 * (in their order), each series (in `order`; one, unnamed, without a
 * series) holds its rows there, in the result's order, or one row filled in
 * of no amount (0) where it has none. Rows of the result at no position
 * given are left out: the caller counts them.
 */
function filledTable(
  source: HercegTable,
  x: string,
  positions: readonly (number | string)[],
  series: string | null,
  order: readonly string[],
  measures: readonly string[],
): FilledTable {
  const named = source.kind(x) === "category";
  const placeOf = (row: number): number | string | undefined => {
    if (named) {
      const { codes, dictionary } = source.categories(x);
      return dictionary[codes[row] ?? -1];
    }
    const value = source.numbers(x)[row] ?? Number.NaN;
    return Number.isFinite(value) ? value : undefined;
  };
  const seriesOf = (row: number): string | null => {
    if (series === null) return null;
    const { codes, dictionary } = source.categories(series);
    return dictionary[codes[row] ?? -1] ?? null;
  };
  const key = (at: number | string, value: string | null) => JSON.stringify([at, value ?? null]);
  const rowsAt = new Map<string, number[]>();
  for (let row = 0; row < source.length; row++) {
    const at = placeOf(row);
    if (at === undefined) continue;
    const own = key(at, seriesOf(row));
    const list = rowsAt.get(own);
    if (list) list.push(row);
    else rowsAt.set(own, [row]);
  }
  const places: (number | string)[] = [];
  const seriesValues: (string | null)[] = [];
  const values: number[][] = measures.map(() => []);
  const own: (number | undefined)[] = [];
  const each = series === null ? [null] : order;
  for (const at of positions) {
    for (const value of each) {
      const rows = rowsAt.get(key(at, value));
      if (rows === undefined) {
        places.push(at);
        seriesValues.push(value);
        for (const list of values) list.push(0);
        own.push(undefined);
        continue;
      }
      for (const row of rows) {
        places.push(at);
        seriesValues.push(value);
        measures.forEach((measure, index) => {
          values[index]?.push(source.numbers(measure)[row] ?? Number.NaN);
        });
        own.push(row);
      }
    }
  }
  const columns = recordByName<ColumnInput>();
  columns[x] = named
    ? encodedCategory(
        Int32Array.from(places, (at) => positions.indexOf(at)),
        positions.map(String),
      )
    : source.kind(x) === "time"
      ? time(Float64Array.from(places as number[]))
      : Float64Array.from(places as number[]);
  if (series !== null) columns[series] = category(seriesValues);
  measures.forEach((measure, index) => {
    columns[measure] = new Float64Array(values[index] ?? []);
  });
  return {
    table: tableOf(columns, source, own),
    filled: Uint8Array.from(own, (row) => (row === undefined ? 1 : 0)),
  };
}

/**
 * The positions rows of a table have along `x`: a category's values in the
 * order rows first hold them (the empty group last), or numbers and times
 * ascending.
 */
function positionsOf(source: HercegTable, x: string): (number | string)[] {
  if (source.kind(x) === "category") return categoryValues(source, x);
  const values = source.numbers(x);
  const seen = new Set<number>();
  for (let row = 0; row < source.length; row++) {
    const value = values[row] ?? Number.NaN;
    if (Number.isFinite(value)) seen.add(value);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * The table a stack of series draws: at every position any row has (and,
 * with `periods`, every period from the first to the last), every series.
 * A series with no row at a position contributes nothing there: a row of
 * no amount is filled in, so no series is interpolated inside the stack
 * and the stack breaks only where no series has a row.
 */
export function stackTable(
  source: HercegTable,
  x: VizColumn,
  series: string,
  order: readonly string[],
  measures: readonly string[],
  periods: boolean,
  timeZone: string,
): FilledTable {
  const unit = x.unit;
  const every =
    periods && unit !== undefined && source.kind(x.name) !== "category"
      ? periodsOf(source.numbers(x.name), unit, timeZone)
      : undefined;
  const positions = every ?? positionsOf(source, x.name);
  return filledTable(source, x.name, positions, series, order, measures);
}

/**
 * The rows a line or area draws with the periods a time grouping lacks
 * filled in with zero: every period from the first to the last, for every
 * series. Undefined where the grouping has no unit, or spans too many
 * periods to fill: it draws as it is. A row without a time has no period
 * (the caller counts it).
 */
export function zeroPeriods(
  source: HercegTable,
  x: VizColumn,
  series: string | null,
  order: readonly string[],
  measures: readonly string[],
  timeZone: string,
): FilledTable | undefined {
  const unit = x.unit;
  if (unit === undefined) return undefined;
  const periods = periodsOf(source.numbers(x.name), unit, timeZone);
  if (periods === undefined || periods.length * Math.max(1, order.length) > MAX_FILLED) {
    return undefined;
  }
  return filledTable(source, x.name, periods, series, order, measures);
}

/** Why a chart whose rows share places, and that could split them, does not draw them. */
const SPLIT_THEM =
  "Its rows share places along the axis and would be drawn over each other: split them by a grouping in its settings.";

/**
 * Whether two rows drawn share a place: a value along the axis (a missing
 * one too, on a category axis, where it is the empty group), and a series.
 */
function sharePlaces(source: HercegTable, x: string, series: string | undefined): boolean {
  const seen = new Set<string>();
  const category = source.kind(x) === "category";
  for (let row = 0; row < source.length; row++) {
    const at = source.value(x, row);
    if (!category && (typeof at !== "number" || !Number.isFinite(at))) continue;
    const key = JSON.stringify([at, series === undefined ? null : source.value(series, row)]);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/** Whether rows are in the order of a field's numbers, rows without one last (as Herceg sorts). */
function ascending(source: HercegTable, field: string): boolean {
  const values = source.numbers(field);
  let before = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < source.length; row++) {
    const value = values[row] ?? Number.NaN;
    const at = Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
    if (at < before) return false;
    before = at;
  }
  return true;
}

/** Whether some value of a field is on more than one row. */
function repeats(source: HercegTable, field: string): boolean {
  const seen = new Set<string | number | null>();
  for (let row = 0; row < source.length; row++) {
    const value = source.value(field, row);
    if (seen.has(value)) return true;
    seen.add(value);
  }
  return false;
}

/**
 * The order of categories along their axis by the first measure: by each
 * category's total where the measure adds up, else by its largest value,
 * which needs no adding. Ties keep the axis's own order (`categoryValues`:
 * as rows first hold them, the empty group last).
 */
function sortedCategories(
  result: BuildInput<unknown>["result"],
  source: HercegTable,
  x: string,
  measure: VizColumn,
  order: "descending" | "ascending",
): string[] {
  const { codes, dictionary } = source.categories(x);
  const totals = new Map<string, string | undefined>();
  const amount = amountsOf(result, measure.name);
  const infinite = new Set<string>();
  const place = new Map(categoryValues(source, x).map((label, index) => [label, index]));
  const values = source.numbers(measure.name);
  const adds = isAdditive(measure);
  for (let row = 0; row < source.length; row++) {
    const label = dictionary[codes[row] ?? -1];
    if (label === undefined) continue;
    const value = values[row] ?? Number.NaN;
    const before = totals.get(label);
    if (value === Infinity) infinite.add(label);
    // A missing value is never zero: a category of none sorts after the others.
    if (!Number.isFinite(value)) {
      if (before === undefined) totals.set(label, undefined);
    } else {
      const own = amount(value);
      totals.set(
        label,
        before === undefined
          ? own
          : adds
            ? sumDigits([before, own])
            : compareDigits(before, own) > 0
              ? before
              : own,
      );
    }
  }
  const sorted = [...totals.entries()].sort((a, b) => {
    if (infinite.has(a[0]) !== infinite.has(b[0]))
      return infinite.has(a[0]) === (order === "descending") ? -1 : 1;
    if (a[1] === b[1]) return (place.get(a[0]) ?? 0) - (place.get(b[0]) ?? 0);
    if (a[1] === undefined) return 1;
    if (b[1] === undefined) return -1;
    return (order === "descending" ? -1 : 1) * compareDigits(a[1], b[1]);
  });
  return sorted.map(([label]) => label);
}

/** What both x and y axes take, so one object serves either orientation. */
interface AxisOptions {
  show?: boolean;
  title?: string;
  format?: Format;
  type?: "log";
  domain?: [number, number] | string[];
  /** Whether the axis runs through zero (bars' value axes do by Herceg's default). */
  zero?: boolean;
}

/**
 * What a chart calls a measure, before those of one name are told apart:
 * its title as a series, where measures are the series or part of each,
 * else the one the field rules give its column.
 */
function measureTitle(
  columns: readonly VizColumn[],
  rules: BuildInput<unknown>["fields"],
  settings: Pick<CartesianSettings, "series" | "seriesSettings" | "y">,
  measure: string,
): string {
  const ofSeries = settings.series === null || settings.y.length > 1;
  const title = ofSeries ? ownValue(settings.seriesSettings, measure)?.title : undefined;
  const column = columnNamed(columns, measure);
  return title ?? (column === undefined ? measure : labelOf(rules, column));
}

interface Drawn {
  marks: ChartMark[];
  info: Record<string, MarkInfo>;
}

export function buildCartesian(
  kind: CartesianKind,
  input: BuildInput<CartesianSettings>,
): ChartDrawing {
  const { result, settings, stats, context } = input;
  const columns = result.columns;
  const x = requireColumn(columns, settings.x, "a grouping for the x axis");
  if (settings.y.length === 0) {
    throw new NoviError(
      "unsupported",
      "This chart needs a number to measure. Choose one in its settings.",
    );
  }
  const measures = settings.y.map((name) => requireColumn(columns, name, "a number to measure"));
  const seriesColumn = settings.series === null ? undefined : columnNamed(columns, settings.series);
  const timeX = isTemporal(x);
  const categoryX = family(x) === "string" || family(x) === "boolean";
  const barred =
    kind === "bar" ||
    kind === "row" ||
    (kind === "combo" &&
      measures.some(({ name }) => settings.seriesSettings[name]?.display === "bar"));
  const thin = barred ? barsAlong(x) : undefined;
  if (thin) throw new NoviError("unsupported", thin);

  // Series: a grouping's values (a number's or a time's as names), the
  // measures themselves, or, split with several measures, a pair of each
  // measure and value ("Revenue, North", `pairs.ts`).
  const named = seriesColumn
    ? withNames(input, input.table, seriesColumn)
    : { table: input.table, fields: input.fields, titles: recordByName<string>() };
  const source = named.table;
  const yNames = measures.map((column) => column.name);
  const values = seriesColumn ? categoryValues(source, seriesColumn.name) : [];
  const paired = seriesColumn !== undefined && measures.length > 1;
  // Past the palette, pairs take their values' colors (`pairsColoredBy`).
  const byValue = paired && settings.pairsColoredBy === "value";
  const seriesKeys =
    paired && !byValue
      ? yNames.flatMap((measure) => values.map((value) => pairKey(measure, value)))
      : seriesColumn
        ? values
        : yNames;
  const own = (key: string) => settings.seriesSettings[key];
  // A pair is named by its measure and its value, each as set for it.
  const valueTitles = recordByName<string>();
  for (const value of values) {
    const title = own(value)?.title ?? named.titles[value];
    if (title !== undefined) valueTitles[value] = title;
  }
  const measureTitles = recordByName<string>();
  if (!seriesColumn || paired) {
    for (const measure of yNames) {
      const title = own(measure)?.title;
      if (title !== undefined) measureTitles[measure] = title;
    }
  }
  const fields = withMeasureTitles(
    seriesColumn ? withSeriesTitles(named.fields, seriesColumn.name, valueTitles) : input.fields,
    measureTitles,
  );
  const single = !seriesColumn && measures.length === 1;
  const overrides = recordByName<string | undefined>();
  let scale: { type: "ordinal"; domain: string[]; map: Record<string, string> };
  // Pairs are colored and named by their parts (`seriesPair`), never by
  // their written names, which two pairs may share ("a" with "b, c").
  const pairs =
    paired && !byValue
      ? yNames.flatMap((measure) =>
          values.map((value) => ({
            key: pairKey(measure, value),
            pair: seriesPair(measure, value),
          })),
        )
      : [];
  if (pairs.length > 0) {
    // A pair's color, else its value's, else its measure's, as set before it was a pair.
    for (const { key, pair } of pairs) {
      overrides[key] = own(key)?.color ?? own(pair.value)?.color ?? own(pair.field)?.color;
    }
    const colors = pairColors(yNames, values, context.theme, overrides);
    scale = { type: "ordinal", domain: [], map: colors };
  } else {
    for (const key of seriesKeys) overrides[key] = own(key)?.color;
    scale = colorScale(seriesKeys, context.theme, overrides);
  }
  const seriesName = seriesColumn ? valueNames(fields, seriesColumn.name) : undefined;
  const measureName = (name: string) => measureTitle(columns, input.fields, settings, name);
  // A pair's own title names it over its parts' names, wherever Herceg names it.
  const pairNames = pairs.flatMap(({ key, pair }) => {
    const title = own(key)?.title;
    return title === undefined ? [] : [{ ...pair, name: title }];
  });
  const seriesInfo: SeriesInfo[] =
    pairs.length > 0
      ? pairs.map(({ key, pair }) => ({
          key,
          label:
            own(key)?.title ??
            pairName(measureName(pair.field), seriesName?.(pair.value) ?? pair.value),
          color: scale.map[key] ?? "",
        }))
      : seriesKeys.map((key) => ({
          key,
          label: seriesName?.(key) ?? measureName(key),
          color: scale.map[key] ?? "",
        }));

  // A grouping's values and pairs share one axis, so there is no axis to choose per series.
  if (seriesColumn && kind === "line") {
    for (const info of seriesInfo) info.controls = ["title", "color"];
  }

  // Rows a time or number axis cannot place are counted and left out here:
  // Herceg is handed no row it has no place for. A missing measure is a gap
  // (a line's break, a bar's empty place), never zero; an infinite one is
  // counted, and Herceg leaves it out as it does a missing one, drawing the
  // row's other measures.
  const issues = new IssueList(input);
  const needs: Needed[] = [];
  if (!categoryX) needs.push({ column: x.name, need: "value" });
  for (const column of measures) needs.push({ column: column.name, need: "finite" });
  rowsMeeting(source, needs, issues);
  const onAxis = categoryX
    ? new Uint8Array(source.length).fill(1)
    : Uint8Array.from(source.numbers(x.name), (value) => (Number.isFinite(value) ? 1 : 0));
  const placed = keptRows(source, onAxis, source.fields());
  // A normalized mark's native tooltip divides the plotted coordinates,
  // even though it can show the original amount alongside the share.
  if (settings.stack === "normalized") {
    for (const measure of measures) {
      if (carriedAsDigits(measure)) issues.add("rounded-shares", measure.name, placed.length);
    }
  }

  // Rows: a stack of series holds every series at every position any row
  // has; elsewhere, missing periods are filled with zero where asked. The
  // bounds, what is counted, and the drawing all read this one table.
  let data = placed;
  let filled: Uint8Array | undefined;
  const zero = timeX && settings.missing === "zero";
  if (kind === "area" && settings.stack !== "none" && seriesColumn) {
    ({ table: data, filled } = stackTable(
      placed,
      x,
      seriesColumn.name,
      values,
      yNames,
      zero,
      result.timeZone,
    ));
  } else if (zero && (kind === "line" || kind === "area" || kind === "combo")) {
    const made = zeroPeriods(
      placed,
      x,
      seriesColumn?.name ?? null,
      values,
      yNames,
      result.timeZone,
    );
    if (made) ({ table: data, filled } = made);
  }
  // Herceg joins a line's points, and an area's, in the order of its rows:
  // along times and numbers they are handed in the axis' order, so a line
  // never runs back over the points it passed.
  if (filled === undefined && !categoryX && !ascending(data, x.name)) {
    const at = data.numbers(x.name);
    const rows = Array.from(at, (_, row) => row).sort((a, b) => (at[a] ?? 0) - (at[b] ?? 0));
    // Each still the result's row it is, for the click on it.
    data = rowsOf(data, rows, data.fields());
  }
  // Rows sharing a place along the axis (and a series) would be drawn over
  // each other, unless they stack: then they add up, as they may.
  if (settings.stack === "none" || kind === "line" || kind === "combo") {
    if (sharePlaces(data, x.name, seriesColumn?.name)) {
      const split =
        seriesColumn === undefined && columns.some((column) => isDimension(column) && column !== x);
      throw new NoviError(
        "unsupported",
        split ? SPLIT_THEM : (covering(columns, stats, x, kind !== "combo") ?? ONE_ROW_PER_PLACE),
      );
    }
  }
  const continuity: Continuity | undefined =
    timeX && settings.missing === "gap" && x.unit !== undefined
      ? { maxGap: { milliseconds: LONGEST[x.unit] * 1.5 } }
      : undefined;
  const curve = settings.curve === "step" ? ("step" as const) : settings.curve;
  // Bars whose groupings never repeat take the whole band, colored by the second grouping.
  // Pairs need a color each, which one bar per band cannot show.
  const colorOnly =
    seriesColumn !== undefined &&
    !paired &&
    (kind === "bar" || kind === "row") &&
    !repeats(data, x.name);
  // Series and colors name their field as a field, never by a bare `color`
  // name, which Herceg would refuse for a column named like a CSS color.
  // Pairs colored by their values share their value's color and entry.
  const seriesOption = seriesColumn
    ? colorOnly
      ? { series: false as const, encode: { color: { field: seriesColumn.name } } }
      : byValue
        ? {
            series: seriesColumn.name,
            encode: { color: { seriesPart: "series" as const } },
            label: [...PAIR_LABEL],
          }
        : paired
          ? {
              series: seriesColumn.name,
              label: [...PAIR_LABEL],
              ...(pairNames.length > 0 ? { pairNames } : {}),
            }
          : { series: seriesColumn.name }
    : {};
  // One measure and no split: the palette's first color, the chart's accent.
  const singleKey = seriesKeys[0] ?? "";
  if (single) {
    const own = overrides[singleKey];
    scale.map[singleKey] =
      own === undefined ? paletteColor(0, context.theme) : chosenColor(own, context.theme);
  }
  const singleColor = single ? { color: scale.map[singleKey] ?? "" } : {};
  // Bars of one color along a grouping with an empty group: that bar takes
  // the empty group's neutral color, the others the series' own.
  const bands = categoryX ? categoryValues(data, x.name) : [];
  const emptyBar = single && (kind === "bar" || kind === "row") && bands.includes(EMPTY);
  const barColor = emptyBar
    ? { series: false as const, encode: { color: { field: x.name } } }
    : singleColor;
  if (emptyBar) {
    for (const band of bands) {
      scale.domain.push(band);
      scale.map[band] = band === EMPTY ? emptyColor(context.theme) : (scale.map[singleKey] ?? "");
    }
  }
  if (!paired || byValue) {
    for (const info of seriesInfo) info.color = scale.map[info.key] ?? info.color;
  }
  const dimensions = seriesColumn ? [x.name, seriesColumn.name] : [x.name];
  const yField = yNames.length === 1 ? (yNames[0] ?? "") : yNames;

  // Only the left axis takes fixed ends and counts rows drawn past them.
  const axes = valueAxes(
    measures,
    separateAxes(kind, settings.series) ? settings.seriesSettings : recordByName(),
    measureName,
  );
  const { left } = axes;
  const extents = valueExtents(
    result,
    kind,
    settings,
    data,
    x.name,
    seriesColumn?.name,
    values,
    left.map((column) => column.name),
    paired,
  );
  const span = extentOf(extents);
  // A goal reads where its measure reads, whichever axis that is. Only the
  // left one takes fixed ends, a logarithmic scale, and stacks to 100%.
  const goalSide = axes.of(settings.goalFor ?? "");
  const goalAxis: GoalAxis = {
    side: goalSide,
    along: kind === "row" ? "x" : "y",
    measures: axes.groups.find(([side]) => side === goalSide)?.[1] ?? [],
    ...(goalSide === "left"
      ? { scale: settings.yScale, min: settings.yMin, max: settings.yMax }
      : { scale: "linear", min: null, max: null }),
    shares: settings.stack === "normalized" ? (span ?? [0, 1]) : undefined,
  };
  const valueFormat =
    settings.stack === "normalized"
      ? { style: "percent" as const, maximumFractionDigits: 0 }
      : valueAxisFormat(
          left,
          settings.columns,
          stats,
          settings.stack === "stacked" ? span : undefined,
        );
  const drawn: Drawn = { marks: [], info: {} };
  const markInfo = (table: HercegTable, names: readonly string[]): MarkInfo => ({
    table,
    dimensions,
    measures: names,
    ...(filled && table === data ? { filled } : {}),
  });

  if (kind === "line" && (axes.right.length > 0 || axes.named.length > 0)) {
    // A mark per axis, one series per measure on it.
    for (const [side, members] of axes.groups) {
      const names = members.map((column) => column.name);
      const id = side === "left" ? "line" : `line-${side}`;
      drawn.marks.push(
        line(data, {
          id,
          x: x.name,
          y: names,
          ...(side === "left" ? {} : { axis: side }),
          curve,
          markers: settings.markers,
          ...(continuity ? { continuity } : {}),
        }),
      );
      drawn.info[id] = markInfo(data, names);
    }
  } else if (kind === "line") {
    drawn.marks.push(
      line(data, {
        id: "line",
        x: x.name,
        y: yField,
        ...seriesOption,
        ...singleColor,
        curve,
        markers: settings.markers,
        ...(continuity ? { continuity } : {}),
      }),
    );
    drawn.info.line = markInfo(data, yNames);
  } else if (kind === "area") {
    // Every series holds every position of a stack (`stackTable`), so the
    // stack breaks only across periods with no rows: there it leaves the gap
    // a line leaves, or, without a `continuity`, connects across.
    const stack =
      settings.stack === "none"
        ? undefined
        : paired
          ? {
              offset: settings.stack === "normalized" ? ("fill" as const) : ("zero" as const),
              groupBy: "field" as const,
            }
          : settings.stack === "normalized"
            ? ("fill" as const)
            : true;
    drawn.marks.push(
      area(data, {
        id: "area",
        x: x.name,
        y: yField,
        ...seriesOption,
        ...singleColor,
        curve,
        markers: settings.markers,
        ...(stack !== undefined ? { stack } : {}),
        ...(continuity ? { continuity } : {}),
      }),
    );
    drawn.info.area = markInfo(data, yNames);
  } else if (kind === "bar" || kind === "row") {
    // Pairs stack each measure's values in a stack of its own, the
    // measures' stacks side by side.
    const stack =
      settings.stack === "none"
        ? undefined
        : paired
          ? {
              offset: settings.stack === "normalized" ? ("fill" as const) : ("zero" as const),
              groupBy: "field" as const,
            }
          : settings.stack === "normalized"
            ? ("fill" as const)
            : true;
    // Values on bars, which a person turned on, are written as their
    // column writes them, as the tooltips and the table give them; on a
    // stack to 100% Herceg writes each bar's share, as its tooltip does.
    const labels = settings.labels ? true : undefined;
    if (kind === "bar") {
      drawn.marks.push(
        bar(data, {
          id: "bar",
          orient: "x",
          x: x.name,
          y: yField,
          ...seriesOption,
          ...barColor,
          ...(stack !== undefined ? { stack } : {}),
          ...(labels !== undefined ? { labels } : {}),
        }),
      );
    } else {
      drawn.marks.push(
        bar(data, {
          id: "bar",
          orient: "y",
          x: yField,
          y: x.name,
          ...seriesOption,
          ...barColor,
          ...(stack !== undefined ? { stack } : {}),
          ...(labels !== undefined ? { labels } : {}),
        }),
      );
    }
    drawn.info.bar = markInfo(data, yNames);
  } else {
    drawCombo(drawn, data, x, measures, axes, settings, scale.map, continuity, curve, dimensions);
    if (filled) for (const info of Object.values(drawn.info)) info.filled = filled;
  }

  // Values written on lines and areas, a combo's too: text at each point,
  // on the measure's own axis. A combo's bars write theirs where they
  // stand, and a line's keep off them (one group of labels, VALUES).
  // The empty group's values are written at its band's index: Herceg's
  // text alternative names a text's band placed by index through the
  // field's text, and one placed by its key by the key. The bands are then
  // the axis' domain, so the index is the band's.
  const emptyBand = categoryX ? bands.indexOf(EMPTY) : -1;
  let labelBands = false;
  const valued =
    kind === "line" || kind === "area"
      ? yNames
      : kind === "combo"
        ? yNames.filter((name) => settings.seriesSettings[name]?.display !== "bar")
        : [];
  const written = settings.labels && valued.length > 0 && !isSmall(context);
  // Bars write theirs at any size.
  const writtenOnBars = settings.labels && valued.length < yNames.length;
  if (written) {
    const fields = [...dimensions, ...yNames];
    const groups: { rows: HercegTable; at: string | { data: number }; id: string }[] = [];
    if (filled) {
      // Rows filled in are no rows of the result: no value is written there.
      groups.push({
        rows: keptRows(
          data,
          filled.map((flag) => 1 - flag),
          fields,
        ),
        at: x.name,
        id: "",
      });
    } else if (emptyBand >= 0) {
      const { codes, dictionary } = data.categories(x.name);
      const code = dictionary.indexOf(EMPTY);
      const empty = Uint8Array.from(codes, (each) => (each === code ? 1 : 0));
      groups.push(
        {
          rows: keptRows(
            data,
            empty.map((flag) => 1 - flag),
            fields,
          ),
          at: x.name,
          id: "",
        },
        { rows: keptRows(data, empty, fields), at: { data: emptyBand }, id: "-empty" },
      );
      labelBands = true;
    } else {
      groups.push({ rows: data, at: x.name, id: "" });
    }
    for (const name of valued) {
      const side = axes.of(name);
      for (const group of groups) {
        drawn.marks.push(
          text(group.rows, {
            id: `values-${name}${group.id}`,
            x: group.at,
            y: { field: name, offset: -10 },
            ...(side === "left" ? {} : { axis: side }),
            label:
              kind === "combo"
                ? { field: name, overlap: "move", overlapGroup: VALUES }
                : { field: name, overlap: "hide" },
            pick: false,
            inspect: false,
          }),
        );
      }
    }
  }

  // The goal's name keeps off the values written beside it, a combined
  // chart's bars' and lines' among them.
  const goal = goalOf(
    input,
    settings,
    { ...goalAxis, values: written || writtenOnBars },
    measureNames(yNames, measureName),
    issues,
    {
      place: { attachment: "start" },
      overlap: "move",
      ...(kind === "combo" ? { overlapGroup: VALUES } : {}),
    },
  );
  if (goal) drawn.marks.push(goal.mark);

  let domain: [number, number] | undefined;
  if (settings.yMin !== null || settings.yMax !== null) {
    const set = boundedDomain(
      { min: settings.yMin, max: settings.yMax },
      goalSide === "left" ? reaching(span, settings.goal, goalAxis) : span,
      settings.yScale,
      true,
    );
    domain = set;
    issues.add("cut-off", left[0]?.name ?? x.name, rowsCut(extents, set, filled));
  }
  // With named axes Herceg titles and colors an axis by its single
  // series. Only override this for a custom title or to suppress it.
  const titleFor = (members: VizColumn[], title: string) => {
    if (!axes.named.length) return axisTitle(title, context);
    if (isSmall(context) || !title.trim()) return { title: "" };
    return members.length === 1 && members[0] && title === measureName(members[0].name)
      ? {}
      : { title };
  };
  const valueAxis: AxisOptions = {
    show: kind === "row" ? settings.showXAxis : settings.showYAxis,
    ...titleFor(left, kind === "row" ? settings.xTitle : settings.yTitle),
    ...(valueFormat ? { format: valueFormat } : {}),
    ...(settings.yScale === "log" ? { type: "log" as const } : {}),
    ...wholeTicks(left, {
      log: settings.yScale === "log",
      shares: settings.stack === "normalized",
    }),
    ...(domain ? { domain } : {}),
  };
  const groupAxis: AxisOptions = {
    show: kind === "row" ? settings.showYAxis : settings.showXAxis,
    ...axisTitle(kind === "row" ? settings.yTitle : settings.xTitle, context),
    ...timeAxisFormat(input.fields, x),
  };
  const sorted =
    categoryX && settings.sort !== "data" && (kind === "bar" || kind === "row") && measures[0]
      ? sortedCategories(result, data, x.name, measures[0], settings.sort)
      : undefined;
  if (sorted) {
    groupAxis.domain = sorted;
  } else if (labelBands) {
    groupAxis.domain = bands;
  }

  const legend = legendOption(
    settings.legend,
    seriesInfo.map((one) => one.label),
    context,
    {
      issues,
      column: seriesColumn?.name ?? measures[0]?.name ?? x.name,
      rows: result.rowCount,
    },
  );
  const options: ChartConfig = {
    ...baseOptions(input, settings),
    ...weekStartOf(x, firstTime(data, x.name), input.result.timeZone),
    fields,
    marks: drawn.marks,
    scales: {
      color:
        pairs.length > 0
          ? {
              type: "ordinal",
              domain: pairs.map(({ pair }) => pair),
              map: pairs.map(({ key, pair }) => [pair, scale.map[key] ?? ""] as const),
            }
          : scale,
    },
    // Bars colored by a grouping list the colors, not the measure as a series.
    legend: colorOnly && legend !== false ? { ...legend, include: [{ scale: "color" }] } : legend,
  };
  // Horizontal bars name every bar while there is room for the names.
  if (
    kind === "row" &&
    categoryX &&
    settings.showYAxis &&
    bands.length > 0 &&
    (context.height - 80) / bands.length >= NAME_HEIGHT
  ) {
    const nameOf = valueNames(fields, x.name);
    const { title } = valueAxis;
    const plot = plotRoom(context, [], {
      ...(typeof title === "string" && title !== "" ? { title } : {}),
      legend: { option: legend, names: seriesInfo.map((one) => one.label) },
    });
    Object.assign(options, namedByField((sorted ?? bands).map(nameOf), context, plot.height));
  }
  if (kind === "row") {
    options.x = valueAxis;
    options.y = groupAxis;
  } else {
    options.x = groupAxis;
    options.y = valueAxis;
  }
  if (axes.right.length > 0 || axes.named.length > 0) {
    // All linear axes run through zero unless a person set the left one's ends.
    if (domain === undefined && settings.yScale !== "log") valueAxis.zero = true;
    const axisOptions = (members: VizColumn[]) => {
      const format = valueAxisFormat(members, settings.columns, stats);
      return {
        ...(axes.named.length && isSmall(context) ? { title: "" } : {}),
        ...(format ? { format } : {}),
        ...wholeTicks(members),
        zero: true,
      };
    };
    const [only] = axes.right;
    if (only) {
      const title =
        axes.right.length === 1 ? columnTitle(columns, settings.columns, only.name) : "";
      options.yRight = { ...titleFor(axes.right, title), ...axisOptions(axes.right) };
    }
    if (axes.named.length) {
      // Leave the bottom tick in place even without an x axis. Otherwise
      // labels at the edge move inwards, away from their values.
      if (!settings.showXAxis) options.padding = { bottom: 8 };
      options.yAxes = axes.named.map(
        ([name, members]): NamedYAxisOptions => ({
          name,
          place: { side: "right" },
          ...axisOptions(members),
        }),
      );
    }
  }
  return {
    kind: "chart",
    options,
    series: seriesInfo,
    marks: drawn.info,
    annotations: drawn.marks.flatMap((mark) => {
      const id = "spec" in mark ? mark.spec.id : undefined;
      return typeof id === "string" && drawn.info[id] === undefined ? [id] : [];
    }),
    ...(goal ? { lines: [goal.line], settingIssues: goal.moved } : {}),
    // Brushing a time axis selects a range of periods.
    ...(timeX && kind !== "row" ? { brush: x.name } : {}),
    truncated: result.truncated,
    issues: issues.issues,
  };
}

/** Where each row is drawn along the value axis: its lowest and highest point, NaN for none. */
interface Extents {
  low: Float64Array;
  high: Float64Array;
}

/**
 * Where each row is drawn along the value axis, as the chart draws it: a
 * bar or an area from zero to its value, a line's point at its value, and
 * a stack's segment from the rows below it to its top (positive values up,
 * negative down), layered as Herceg layers stacks (series in legend order,
 * then measures in order), as a share of its position's whole where
 * stacked to 100%. `measures` are those along the axis.
 */
function valueExtents(
  result: BuildInput<unknown>["result"],
  kind: CartesianKind,
  settings: CartesianSettings,
  data: HercegTable,
  x: string,
  series: string | undefined,
  seriesOrder: readonly string[],
  measures: readonly string[],
  paired = false,
): Extents {
  const low = new Float64Array(data.length).fill(Number.NaN);
  const high = new Float64Array(data.length).fill(Number.NaN);
  const widen = (row: number, from: number, to: number) => {
    low[row] = Number.isNaN(low[row] ?? Number.NaN) ? from : Math.min(low[row] ?? from, from);
    high[row] = Number.isNaN(high[row] ?? Number.NaN) ? to : Math.max(high[row] ?? to, to);
  };
  const values = measures.map((name) => data.numbers(name));
  // A row a time or number axis cannot place is left out, so it reaches nowhere.
  const along = data.kind(x) === "category" ? undefined : data.numbers(x);
  const placed = (row: number) => along === undefined || Number.isFinite(along[row] ?? Number.NaN);
  const stacked =
    settings.stack !== "none" && (kind === "bar" || kind === "row" || kind === "area");
  if (!stacked) {
    measures.forEach((name, index) => {
      const own = values[index];
      const display = settings.seriesSettings[name]?.display ?? (index === 0 ? "bar" : "line");
      const point = kind === "line" || (kind === "combo" && display === "line");
      for (let row = 0; own && row < data.length; row++) {
        const value = own[row] ?? Number.NaN;
        if (!Number.isFinite(value) || !placed(row)) continue;
        widen(row, point ? value : Math.min(0, value), point ? value : Math.max(0, value));
      }
    });
    return { low, high };
  }
  // Pairs stack each measure apart: a stack per position and measure.
  const position = (row: number, measure: number) =>
    paired ? JSON.stringify([data.value(x, row), measure]) : String(data.value(x, row));
  const rank = new Map(seriesOrder.map((key, index) => [key, index]));
  const layer = (row: number) =>
    series === undefined ? 0 : (rank.get(String(data.value(series, row))) ?? seriesOrder.length);
  const rows = Array.from({ length: data.length }, (_, row) => row)
    .filter(placed)
    .sort((a, b) => layer(a) - layer(b) || a - b);
  const amounts = measures.map((name) => amountsOf(result, name));
  const wholes = new Map<string, string>();
  if (settings.stack === "normalized") {
    for (const row of rows) {
      values.forEach((own, measure) => {
        const value = own[row] ?? Number.NaN;
        if (Number.isFinite(value) && value > 0) {
          const at = position(row, measure);
          wholes.set(at, sumDigits([wholes.get(at) ?? "0", amounts[measure]?.(value) ?? "0"]));
        }
      });
    }
  }
  const up = new Map<string, string>();
  const down = new Map<string, string>();
  for (const row of rows) {
    for (const [measure, own] of values.entries()) {
      const value = own[row] ?? NaN;
      if (!Number.isFinite(value)) continue;
      const at = position(row, measure);
      const whole = wholes.get(at);
      const place = (text: string) => (whole && whole !== "0" ? ratio(text, whole) : Number(text));
      const part = amounts[measure]?.(value) ?? "0";
      const stack = part.startsWith("-") ? down : up;
      const before = stack.get(at) ?? "0";
      const after = sumDigits([before, part]);
      stack.set(at, after);
      const from = place(before),
        to = place(after);
      widen(row, Math.min(from, to), Math.max(from, to));
    }
  }
  return { low, high };
}

/** The lowest and highest point drawn, or none. */
function extentOf(extents: Extents): readonly [number, number] | undefined {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (let row = 0; row < extents.low.length; row++) {
    const from = extents.low[row] ?? Number.NaN;
    const to = extents.high[row] ?? Number.NaN;
    if (Number.isNaN(from) || Number.isNaN(to)) continue;
    low = Math.min(low, from);
    high = Math.max(high, to);
  }
  return Number.isFinite(low) ? [low, high] : undefined;
}

/** The rows drawn past the axis' ends; rows a chart `filled` in are not the result's. */
function rowsCut(
  extents: Extents,
  [from, to]: readonly [number, number],
  filled: Uint8Array | undefined,
): number {
  let count = 0;
  for (let row = 0; row < extents.low.length; row++) {
    if (filled?.[row]) continue;
    const low = extents.low[row] ?? Number.NaN;
    const high = extents.high[row] ?? Number.NaN;
    if (Number.isNaN(low) || Number.isNaN(high)) continue;
    if (passes(low, high, [from, to])) count++;
  }
  return count;
}

function drawCombo(
  drawn: Drawn,
  data: HercegTable,
  x: VizColumn,
  measures: readonly VizColumn[],
  axes: ReturnType<typeof valueAxes>,
  settings: CartesianSettings,
  colors: Readonly<Record<string, string>>,
  continuity: Continuity | undefined,
  curve: "linear" | "monotone" | "step",
  dimensions: readonly string[],
): void {
  // Along times and numbers every bar mark must request its own place.
  const groups = axes.groups
    .map(([side, members]) => ({
      side,
      bars: members
        .filter(({ name }) => settings.seriesSettings[name]?.display === "bar")
        .map(({ name }) => name),
    }))
    .filter(({ bars }) => bars.length > 0);
  for (const { side, bars } of groups) {
    const id = `bar-${side}`;
    drawn.marks.push(
      bar(data, {
        id,
        x: x.name,
        y: bars.length === 1 ? (bars[0] ?? "") : bars,
        axis: side,
        ...(groups.length > 1 ? { dodge: true } : {}),
        ...(settings.labels ? { labels: { overlapGroup: VALUES } } : {}),
        ...(bars.length === 1 ? { color: colors[bars[0] ?? ""] ?? "" } : {}),
      }),
    );
    drawn.info[id] = { table: data, dimensions, measures: bars };
  }
  measures.forEach((column) => {
    const display = settings.seriesSettings[column.name]?.display;
    if (display === "bar") return;
    const id = `${display}-${column.name}`;
    const common = {
      id,
      x: x.name,
      y: column.name,
      axis: axes.of(column.name),
      color: colors[column.name] ?? "",
      ...(continuity ? { continuity } : {}),
    };
    drawn.marks.push(
      display === "area"
        ? area(data, { ...common, curve, markers: settings.markers })
        : line(data, { ...common, curve, markers: settings.markers }),
    );
    drawn.info[id] = { table: data, dimensions, measures: [column.name] };
  });
}

/**
 * The overlap group of the values a combined chart writes: its bars' and
 * its lines', which keep off one another (Herceg's `overlapGroup`).
 */
const VALUES = "values";

/**
 * Where a line or an area breaks across periods missing. A missing value
 * is a gap Herceg draws by itself, and counts as left out of none: each
 * measure's field expects its missing values (`fieldRules`).
 */
type Continuity = { maxGap?: { milliseconds: number } };

/** Group measures by jumps of at least this factor in their largest absolute values. */
export const SECOND_AXIS = 10;

/**
 * Each measure's choice, or the automatic groups where none was chosen.
 * A split, or a logarithmic scale, needs no automatic separation.
 */
export function withAxes(
  measures: readonly string[],
  settings: Readonly<Record<string, SeriesSettings>>,
  own: Readonly<Record<string, SeriesSettings>>,
  stats: ResultStats,
  choose = true,
): Record<string, SeriesSettings> {
  const chosen = !choose || measures.some((name) => own[name]?.axis !== undefined);
  const automatic = chosen ? undefined : automaticAxes(measures, stats);
  const sided = recordByName<SeriesSettings>(Object.entries(settings));
  for (const name of measures) {
    sided[name] = { ...settings[name], axis: own[name]?.axis ?? automatic?.get(name) ?? "left" };
  }
  return sided;
}

/** Of three groups the smallest singleton takes its own axis, leaving two shared ones. */
function automaticAxes(
  measures: readonly string[],
  stats: ResultStats,
): Map<string, SeriesAxis> | undefined {
  const peaks = measures
    .map((name) => {
      const { min, max } = statsOf(stats, name);
      const peak = Math.max(
        Math.abs(typeof min === "number" ? min : 0),
        Math.abs(typeof max === "number" ? max : 0),
      );
      return { name, peak };
    })
    .sort((a, b) => a.peak - b.peak);
  const groups: string[][] = [];
  let previous = 0;
  for (const { name, peak } of peaks) {
    if (!(peak > 0)) return;
    if (previous === 0 || peak / previous >= SECOND_AXIS) groups.push([]);
    groups.at(-1)?.push(name);
    previous = peak;
  }
  const axes = new Map<string, SeriesAxis>();
  if (groups.length === 3) {
    const single = groups.findIndex((group) => group.length === 1);
    if (single < 0) return;
    const [measure] = groups.splice(single, 1)[0] ?? [];
    if (measure !== undefined) axes.set(measure, "own");
  }
  if (groups.length !== 2) return;
  for (const name of groups[0] ?? []) axes.set(name, "right");
  return axes;
}

/** Only unsplit measures in these charts can stand on different axes. */
function separateAxes(kind: CartesianKind, series: string | null) {
  return (kind === "combo" || kind === "line") && series === null;
}

/**
 * The axis each measure draws against, in order from the plot out.
 * Herceg reads a declared axis' name aloud, including when it gives way
 * for width. Use the displayed name, distinct even for namesakes and
 * names reserved by the chart or its scales.
 */
function valueAxes(
  measures: readonly VizColumn[],
  settings: Record<string, SeriesSettings>,
  measureName: (name: string) => string,
) {
  const left: VizColumn[] = [];
  const right: VizColumn[] = [];
  const groups = new Map<string, VizColumn[]>([
    ["left", left],
    ["right", right],
  ]);
  const named: [string, VizColumn[]][] = [];
  const byMeasure = new Map<string, string>();
  const reserved = new Set(["x", "y", "yRight", "y_right", "color"]);
  const names = measureNames(
    measures.map((measure) => measure.name),
    measureName,
  );
  for (const measure of measures) {
    let side: string = settings[measure.name]?.axis ?? "left";
    if (side === "own") {
      // The name its measure goes by everywhere, unless the chart keeps that name for itself.
      const others = new Set(
        [...names].flatMap(([each, name]) => (each === measure.name ? [] : [name])),
      );
      side = numberedName(
        measureName(measure.name).trim() || measure.name,
        (name) => reserved.has(name) || groups.has(name) || others.has(name),
      );
      const members: VizColumn[] = [];
      groups.set(side, members);
      named.push([side, members]);
    }
    groups.get(side)?.push(measure);
    byMeasure.set(measure.name, side);
  }
  return {
    left,
    right,
    named,
    groups: [...groups].filter(([, members]) => members.length > 0),
    of: (measure: string) => byMeasure.get(measure) ?? "left",
  };
}
