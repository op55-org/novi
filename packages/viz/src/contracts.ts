import type { BaseMap, ClickedValue, Json, ResultSet, TimeUnit } from "@novi/core";
import type { ChartConfig, ItemTarget } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { VizColumn } from "./columns.ts";
import type { GridColumnDescription } from "./grid.ts";
import type { SettingsPanel } from "./panel.ts";
import type { ResultStats } from "./stats.ts";
import type { HercegTable } from "./table.ts";
import type { Appearance } from "./theme.ts";
import type { MessageValues, Translate } from "./words.ts";

/**
 * The contracts of a visualization: what the picker reads at once, what
 * is loaded when a visualization is used, what it is given to draw, and
 * what it returns.
 */

/**
 * A group of the picker: an id definitions share, and its name in the
 * picker (in English; the app translates it).
 */
export interface VisualizationGroup {
  id: string;
  label: string;
}

/** The built-in groups, for definitions to name. */
export const GROUPS = {
  tables: { id: "tables", label: "Tables" },
  numbers: { id: "numbers", label: "Numbers" },
  timeAndComparison: { id: "time-and-comparison", label: "Time and comparison" },
  partOfWhole: { id: "part-of-whole", label: "Part of a whole" },
  distributionAndRelation: { id: "distribution-and-relation", label: "Distribution and relation" },
  flowAndOther: { id: "flow-and-other", label: "Flow and other" },
} as const satisfies Record<string, VisualizationGroup>;

/**
 * The built-in groups in the order the picker shows them. A group a
 * definition brings of its own comes after these (see the registry's
 * `groups`).
 */
export const VISUALIZATION_GROUPS: readonly VisualizationGroup[] = Object.values(GROUPS);

/** The shapes an icon is drawn with. */
export type IconShape = "path" | "circle" | "ellipse" | "line" | "polyline" | "polygon" | "rect";

/** The attributes of an icon's shapes: geometry, and `fill: "currentColor"` for a solid dot. */
export type IconAttribute =
  | "d"
  | "cx"
  | "cy"
  | "r"
  | "rx"
  | "ry"
  | "x"
  | "y"
  | "x1"
  | "y1"
  | "x2"
  | "y2"
  | "width"
  | "height"
  | "points"
  | "fill";

/** One shape of an icon and its geometry, as SVG writes it. */
export type IconElement = readonly [IconShape, Readonly<Partial<Record<IconAttribute, string>>>];

/**
 * A visualization's icon: shapes on a 24 by 24 grid, stroked in the text's
 * color at 2 pixels with round ends and joins, as Lucide draws its icons.
 * Any Lucide icon is its `node` without the keys; an icon of one's own is
 * drawn on the same grid.
 */
export type VisualizationIcon = readonly IconElement[];

/**
 * The shape a page shows while a visualization loads, so the skeleton has
 * the shape of what is coming: bars along axes, rows of a table, a large
 * number, a round chart, or one block.
 */
export type SkeletonShape = "bars" | "rows" | "number" | "round" | "block";

/**
 * How well a visualization fits a result. A fit has a score from 0 to 1
 * (the picker shows the best first), and may say how strongly the result
 * should be drawn this way when no one has chosen: `automatic`, from 0 to
 * 1, the automatic choice being the fit that says so most strongly (see
 * the registry's `automatic`). Left out, or 0, it is never chosen
 * automatically. A misfit says why in words a person can act on ("Needs a
 * number to measure").
 */
export type Suitability =
  | { fits: true; score: number; automatic?: number | undefined }
  | { fits: false; reason: string };

/** Instance resources shared by the drawing and the settings panel, never stored with a question. */
export interface VizResources {
  baseMap?: BaseMap | null;
}

/** Where and how a drawing is shown. */
export interface VizContext extends VizResources {
  /** A service this view tried already, or a credit the plot cannot fit. */
  baseMapFailure?: "load" | "layout";
  /** The zone times are written in: the result's, so everyone sees the same bars. */
  timeZone: string;
  /** BCP 47 locale numbers and dates are written in. */
  locale: string;
  /** The size it is drawn at, in CSS pixels. */
  width: number;
  height: number;
  /** Whether a finger is the page's primary pointer, for which what is pressed is drawn larger. */
  touch?: boolean | undefined;
  /** In the app, where people hover and click, or output without a page (exports). */
  mode: "interactive" | "static";
  /** Follow the page's light or dark mode, or draw in one. Static output needs one. */
  theme: Appearance;
  /**
   * Translates the words a drawing writes itself ("(empty)", "Other", what
   * it says of rows it leaves out), keyed by their English text (see
   * `VIZ_MESSAGES` for those that count). English when left out.
   */
  translate?: Translate | undefined;
}

/** Settings as stored: only what a person changed, by key. */
export type StoredSettings = Readonly<Record<string, Json>>;

/**
 * Why a stored setting was left out:
 *
 * | Reason | The setting |
 * | --- | --- |
 * | `gone` | Named a column for a part of the drawing (an axis, the slices, a size) that the result no longer has. |
 * | `unfit` | Named a column the result has, but that cannot be used for that part, or that a picker apart from it holds (`heldBy`). |
 * | `dropped` | Was one entry of a list that keeps the rest (a table's column order, a column's title or format) for a column the result no longer has. |
 * | `invalid` | Held a value of the wrong kind. |
 * | `unmet` | Asked for what the result cannot be drawn as (a stack of values that do not add up, a logarithmic axis over zero), and was drawn otherwise. The default. |
 */
export type SettingIssueReason = "gone" | "unfit" | "dropped" | "invalid" | "unmet";

/**
 * A stored setting that was left out, and why. `resolve` gives each in
 * English, its `message` written with `{name}` placeholders filled from
 * `values` (and `{column}` with the name people see for `column`);
 * `resolveSettings` writes them for a person: a setting named by its
 * label in the panel, a column by the name it was saved under, in the
 * words of a translation.
 */
export interface SettingIssue {
  key: string;
  /** The column it named, when it named one. */
  column?: string | undefined;
  /** Why; `unmet` when left out. */
  reason?: SettingIssueReason | undefined;
  /**
   * What a person reads. From `resolve`, English with placeholders; from
   * `resolveSettings`, written: "Order could not be used as saved; “As in
   * the results” is shown."
   */
  message: string;
  /** Values of the message's placeholders; `{column}` is `column`'s name where it is not among them. */
  values?: MessageValues | undefined;
  /**
   * Where `unfit` because a picker apart from this one holds the column
   * (`ColumnControl.apartFrom`): that picker's key.
   */
  heldBy?: string | undefined;
  /**
   * For a setting repeated per series or per column (`per-series`,
   * `per-column`): the series' key or the column's name, and the key of the
   * control inside it.
   */
  entry?: { name: string; key: string } | undefined;
  /** Where a stored value was of the wrong kind (`invalid`): the value used instead. */
  shown?: Json | undefined;
  /** Once written: the English text it was written from, by which it is translated. */
  source?: string | undefined;
}

/** Complete settings: what was stored and still makes sense, the rest chosen from the result. */
export interface Resolved<S> {
  settings: S;
  issues: SettingIssue[];
}

/** What `build` draws from. */
export interface BuildInput<S> {
  result: ResultSet;
  /**
   * `chartTable(result)`: the result as a Herceg table, where a text or
   * boolean column's missing value is the empty group's key (`EMPTY`), so
   * a grouping's rows with no value are drawn as a group of their own.
   */
  table: HercegTable;
  /** `fieldRules(result.columns, settings.columns)`, which write the empty group's key. */
  fields: FieldRule[];
  stats: ResultStats;
  settings: S;
  context: VizContext;
}

/**
 * Why rows of a result are not drawn as they are:
 *
 * | Reason | The rows |
 * | --- | --- |
 * | `missing` | Have no value where the drawing must place one: a time on a time axis, a number on a number axis, coordinates, a size, a part's amount. |
 * | `infinite` | Have an infinite number there. |
 * | `too-large` | Have a number there past what a double, or the drawing, can place. |
 * | `negative` | Have a negative amount where only zero or more can be drawn (a slice, a rectangle of a treemap). |
 * | `not-positive` | Have zero or less where only more than zero can be drawn (a flow's width). |
 * | `no-place` | Have a latitude or a longitude that no place has: beyond 90° or 180° either way. |
 * | `unpaired` | Hold one of the two values a chart compares, with no row of the other to go with them. |
 * | `repeated` | Share their place with a later row, which is the one drawn (a radar's spoke, a heatmap's cell). |
 * | `cycle` | Flow back to where they came from (a Sankey diagram). |
 * | `outside-range` | Have an open or a close outside their low and high: a candle cannot be drawn of them. |
 * | `beyond-first` | Come after the one row a tile or dial shows. |
 * | `earlier` | Come before the two periods a trend compares, where its line of every period is off. |
 * | `cut-off` | Are drawn past an end a person set for the value axis, and cut off there. |
 * | `shared` | Share a pivot's cell with another row, where their measure does not add up: the cell says it holds several values, and theirs are not shown. |
 * | `gathered` | Are drawn as one part with others: a pie's smaller slices, as "Other". |
 * | `small-group` | Are of a group past the most a drawing has room for: the groups with the most rows are drawn. |
 * | `folded` | Are of a tree's smaller groups, past those there is room for: they are drawn as part of the group around theirs, which adds them up, and not apart. |
 * | `thin-link` | Are of a link past the most a drawing has room for: the widest are drawn. |
 * | `no-link` | Name one thing and nothing it is linked to: the thing is drawn, and they add no link. |
 * | `goal-outside` | Are drawn without the goal set for them, which their axis cannot show. |
 */
export type DrawingIssueReason =
  | "missing"
  | "infinite"
  | "too-large"
  | "negative"
  | "not-positive"
  | "no-place"
  | "not-on-map"
  | "unpaired"
  | "repeated"
  | "cycle"
  | "outside-range"
  | "beyond-first"
  | "earlier"
  | "ends-early"
  | "no-room"
  | "open"
  | "cut-off"
  | "shared"
  | "gathered"
  | "small-group"
  | "folded"
  | "thin-link"
  | "no-link"
  | "approximate"
  | "rounded-shares"
  | "lossy"
  | "unread"
  | "not-finite"
  | "size-key"
  | "color-key"
  | "unnamed"
  | "unbalanced"
  | "goal-outside";

/**
 * Rows of the result a drawing does not show as they are, and why: the
 * page says so beside the drawing, so a chart never leaves part of an
 * answer out without saying. Each row is counted once, by the first reason
 * it has.
 */
export interface DrawingIssue {
  /** How many rows. */
  rows: number;
  /** The column whose values are why. */
  column: string;
  reason: DrawingIssueReason;
  /** What a person reads: "3 rows have no Created at and are not shown." */
  message: string;
  /** The English text it was written from, by which it is translated. */
  source?: string | undefined;
}

/**
 * One thing a drawing says of itself, beside it, in its accessible
 * description, and in its exports, in the same words: the rows cut short,
 * rows not drawn, rows drawn otherwise, and settings not used as saved, in
 * that order (`noticesOf`).
 */
export interface Notice {
  /** What it says, in the drawing's words. */
  text: string;
  /** The English text it was written from, by which it is translated. */
  source: string;
  kind: "truncated" | "left-out" | "drawn-otherwise" | "setting";
  /** Several notices said as one line ("3 saved settings could not be used."): each of them. */
  each?: readonly Notice[] | undefined;
}

/** A series a chart draws, as its legend and its per-series settings name it. */
export interface SeriesInfo {
  /**
   * Its key in per-series settings: the series value, the measure's column
   * name, or a pair's key (`pairKey`).
   */
  key: string;
  /** Its stored value when the drawing uses a private key. */
  settingKey?: string;
  label: string;
  color: string;
  /**
   * The keys of the settings set for each series (`PerSeriesControl`) it
   * takes; every one where left out. A pair of a measure and a value is
   * named by its parts, and takes no name of its own.
   */
  controls?: readonly string[] | undefined;
}

/** What a chart's mark draws, so a click on one of its items can be read. */
export interface MarkInfo {
  /**
   * The table the mark draws: the result's, or one reshaped from it with the
   * same column names. A click opens the rows of the result its item is
   * drawn from, so a table says which those are: one of the result's rows
   * (`rowsOf`, `keptRows`, `tableOf`) does so by itself, and one whose rows
   * combine several does by `members`. Where neither says, a click on a
   * number of several rows opens none.
   */
  table: HercegTable;
  /** The rows of the result each row of `table` combines: a sum's, a day's, the two an arrow goes between. */
  members?: readonly (readonly number[])[] | undefined;
  /** The result columns its items stand for: groupings first, then measures. */
  dimensions: readonly string[];
  measures: readonly string[];
  /**
   * The unit a time among `dimensions` is drawn by, where its column's own
   * is finer or it has none: an item stands for the whole period its rows
   * are in (a calendar's day, of orders by the hour or of plain dates), not
   * for their own times.
   */
  drawnBy?: Readonly<Record<string, TimeUnit>> | undefined;
  /**
   * For marks that reshaped the data in a way Herceg's click cannot
   * describe: the values an item stands for, or undefined to read it as
   * any other.
   */
  click?: ((target: ItemTarget) => ClickedValue[] | undefined) | undefined;
  /**
   * For marks whose items Herceg names by a key alone, with no row and no
   * groups: the row of `table` an item shows, undefined where it shows none.
   */
  rowOf?: ((target: ItemTarget) => number | undefined) | undefined;
  /**
   * The rows of `table` the chart filled in where the result has none (a
   * series' place in a stack, a missing period drawn as zero), flagged 1:
   * no row of the result, never counted as shown, and a click on one
   * stands for its groupings alone.
   */
  filled?: Uint8Array | undefined;
}

/** Herceg chart options, without a size: the page's container or an export gives it. */
export interface ChartDrawing {
  kind: "chart";
  options: ChartConfig;
  /** What the chart shows in place of a layer that failed, in English. */
  layerNotice?: string;
  /**
   * Explanations by setting key, of a choice that cannot apply to this
   * answer, or of what it means for it. Read for a control that needs a
   * resource, or is declared to have its help from here (`helpFromDrawing`).
   */
  settingHelp?: Readonly<Record<string, string>>;
  /** How to replace an interactive layer when an existing drawing is exported directly. */
  imageOptions?: (options: ChartConfig) => ChartConfig;
  /** What differs in a picture, said where it is offered. */
  pictureNote?: string;
  /** The series drawn, in legend order. */
  series: SeriesInfo[];
  /** The marks drawn of the result's rows, by their `id`. */
  marks: Readonly<Record<string, MarkInfo>>;
  /**
   * The `id`s of the other marks: lines and words over the data (a goal
   * line, the values written on marks, a donut's total), which stand for
   * no row. Every mark of `options` is one of these or of `marks`.
   */
  annotations?: readonly string[] | undefined;
  /**
   * The lines among them that say something of the whole chart (a goal),
   * in words: for its description, the keyboard's reading, a picture, and a
   * report, which say what is drawn and nothing else.
   */
  lines?: readonly DrawnLine[] | undefined;
  /**
   * A sentence its description adds: the amounts that the sentences Herceg
   * writes read off the places drawn, in their digits (`nearPlaces`).
   */
  said?: string | undefined;
  /**
   * What became of settings that only drawing decides (a goal's measure
   * the chart does not draw), in English as `resolve` gives its issues:
   * the page, the panel, and exports say them as they say those.
   */
  settingIssues?: readonly SettingIssue[] | undefined;
  /**
   * The time column along the x axis, where brushing across the plot
   * selects a range of it (read with a `BrushClick`); absent where a brush
   * would mean nothing.
   */
  brush?: string | undefined;
  truncated: boolean;
  /** Rows not drawn as they are, and why. */
  issues?: DrawingIssue[] | undefined;
}

/** A line drawn across a chart, and what is said of it. */
export interface DrawnLine {
  /** Its mark's `id`, one of the drawing's `annotations`. */
  id: string;
  /** What is written on it, empty for nothing. */
  label: string;
  /** What it is, whole: "Goal for Conversion: 15.0%". Its mark says as much, once, in the chart's description. */
  words: string;
}

/** A table of the result's rows: what the web app makes a Herceg grid model of (see `gridModelOptions`). */
export interface GridDrawing {
  /** Whether the answer can be read in windows, where the page offers them. */
  reading?: DrawingReading;
  kind: "grid";
  /** Every column in the order shown, hidden ones included. */
  columns: GridColumnDescription[];
  fields: FieldRule[];
  /**
   * The rules of a table that reads on, whose rows come from its source
   * and not from the result (`remoteGridModelOptions`): the person's, the
   * metadata's, and the defaults, without those written for the result's
   * own values (a number carried as digits written as them, a text held as
   * another key written as itself), which would write another row's value
   * there. `fields` where absent.
   */
  sourceFields?: FieldRule[] | undefined;
  timeZone: string;
  locale: string;
  /** Aggregates the totals row shows, by column name; null for no totals row. */
  totals: Record<string, "sum" | "count"> | null;
  /**
   * The measures shown under a totals row that do not add up: their
   * totals cell is empty, and `name` (in the drawing's words, "Average is
   * not totalled") is its accessible name, which the page gives it.
   */
  untotalled?: readonly { column: string; name: string }[] | undefined;
  /**
   * The columns its rows are grouped by, outermost first; absent for rows
   * alone. A group's row says its value, how many rows it holds, and the
   * totals' aggregates of its rows where there is a totals row.
   */
  groupBy?: readonly string[] | undefined;
  rowCount: number;
  /** Whether rows were cut short: the app says so, and sorts by asking again. */
  truncated: boolean;
  /** Rows not drawn as they are, and why. */
  issues?: DrawingIssue[] | undefined;
  /** Why the rows are shown as a table instead of the drawing chosen, and what to do: said first. */
  instead?: Pick<Notice, "text" | "source"> | undefined;
}

/** How a drawing reads past the row limit, and what changes where it does. */
export interface DrawingReading {
  allowed: ResultSet["readsOn"];
  notice?: string;
}

/** A crosstab of one grouping by another (see `pivotModelOptions`). */
export interface PivotDrawing {
  /** Whether the answer can be read in windows, where the page offers them. */
  reading?: DrawingReading;
  kind: "pivot";
  /** Displays without mappings specific to the rows in the bounded answer. */
  sourceFields?: FieldRule[];
  /** The grouping whose values are the rows. */
  rows: string;
  /** The grouping whose values become columns. */
  pivot: string;
  /** The measures in each cell, with their titles and their columns' CSS pixels. */
  measures: { column: string; title: string; width?: number | undefined }[];
  /** CSS pixels of the column of the rows' values. */
  rowsWidth?: number | undefined;
  /**
   * The measures that do not add up, whose cells are never added: a cell
   * shows the one value its rows hold, the measure's missing text where
   * they hold none, and `several` ("Several values") where they hold
   * different values, its rows counted in the issues. The other measures'
   * cells are the sums of their rows' values, no value where none has one.
   */
  apart?: { column: string; several: string }[] | undefined;
  /** A totals row and column; only for measures that add up. */
  totals: boolean;
  /**
   * The rows of the answer as a table, where they make more columns than
   * the grid takes (`pivotTooWide`): what is drawn of them. The pivot
   * itself is drawn only while it reads on, which bounds its headings.
   */
  held?: GridDrawing | undefined;
  fields: FieldRule[];
  timeZone: string;
  locale: string;
  truncated: boolean;
  /** Rows not drawn as they are, and why. */
  issues?: DrawingIssue[] | undefined;
}

/** A number, written as its column's display writes it. */
export interface NumberTile {
  type: "number";
  label: string;
  value: number | null;
  text: string;
  /** The same value written short ("1.2M"), for narrow cards. */
  compact: string;
}

/** A number, its change against the period before, and a line of the periods. */
export interface TrendTile {
  type: "trend";
  label: string;
  value: number | null;
  text: string;
  compact: string;
  /** The period the value is for, and the one it is compared with ("Nov 2026"). */
  period: string;
  previousPeriod: string | null;
  previous: number | null;
  previousText: string | null;
  /** The change as a share of the previous value (0.12 is 12% up); null where it has no meaning. */
  change: number | null;
  changeText: string | null;
  direction: "up" | "down" | "flat" | null;
  /** Whether the change is good news, by the setting that says which way is good. */
  good: boolean | null;
  /** A line of every period, as Herceg chart options. */
  sparkline: ChartConfig | null;
}

/** A value against a goal. */
export interface ProgressTile {
  type: "progress";
  label: string;
  value: number | null;
  text: string;
  goal: number;
  goalText: string;
  /** The value's share of the goal, not clamped (1.2 is past the goal). */
  share: number | null;
  shareText: string;
  /** The color of the bar: the palette's, or past the goal its own. */
  color: string;
}

export interface TileDrawing {
  kind: "tile";
  tile: NumberTile | TrendTile | ProgressTile;
  /**
   * The cell of the result the tile shows: its row and column, which a
   * click on the tile stands for (a `TileClick`); null where it shows none.
   */
  source: { row: number; column: string } | null;
  truncated: boolean;
  /** Rows not drawn as they are, and why: the rows besides the one shown. */
  issues?: DrawingIssue[] | undefined;
}

/**
 * The element a self-drawn visualization draws into: in the web app an
 * `HTMLElement`, empty, positioned, and as large as the drawing. This
 * package names no DOM types (it runs in Node too), so a renderer names
 * the parameter as the element it uses: `mount(element: HTMLElement, input)`.
 */
export type DrawingElement = object;

/**
 * The colors and font a self-drawn visualization paints with, as CSS
 * values. In the page they are the app's variables, which follow light and
 * dark mode; for output without a page, literal colors of one mode.
 */
export interface DrawingColors {
  text: string;
  /** Quieter text: labels, notes. */
  muted: string;
  /** The quietest: ticks, placeholders. */
  faint: string;
  /** Lines and borders. */
  line: string;
  /** The surface under the drawing: transparent in the page, where the card shows through. */
  background: string;
  /** One series' color: the palette's first. */
  accent: string;
  /** The series palette, in order. */
  series: readonly string[];
  /** The font of text, as CSS `font-family`. */
  font: string;
}

/** A click on part of a self-drawn visualization: the values that part stands for, and where. */
export interface ElementClickReport {
  /** Values of the result's columns, as a table cell's or a bar's click gives them. */
  values: ClickedValue[];
  /** Where, in CSS pixels from the window's top left: the part's box, or a point (no size). */
  at: { x: number; y: number; width: number; height: number };
  cause: "pointer" | "keyboard";
}

/** What a self-drawn visualization draws from, each time it draws. */
export interface ElementInput<S = unknown> {
  result: ResultSet;
  /** The complete settings `resolve` gave. */
  settings: S;
  /** The element's size, in CSS pixels. */
  width: number;
  height: number;
  colors: DrawingColors;
  /** The zone times are written in, and the locale numbers and dates are. */
  timeZone: string;
  locale: string;
  /**
   * Reports a click on a part that stands for values. Absent where the page
   * takes no clicks: then nothing should look clickable.
   */
  onClick?: ((click: ElementClickReport) => void) | undefined;
}

/** A self-drawn visualization in its element. */
export interface ElementView<S = unknown> {
  /** Draws again: the settings, the result, the size, or the colors changed. */
  update(input: ElementInput<S>): void;
  /** Takes what it drew out of the element, with its listeners and timers. */
  destroy(): void;
}

/**
 * How a visualization draws itself, for what Herceg does not draw: no
 * framework, plain DOM into the element the page gives it.
 */
export interface ElementRenderer<S = unknown> {
  mount(element: DrawingElement, input: ElementInput<S>): ElementView<S>;
  /**
   * The drawing as a standalone SVG document, for exports and scheduled
   * reports. Left out where it can only be drawn in a page: exports then
   * say it cannot be drawn as an image.
   */
  toSVG?(input: ElementInput<S>): string;
}

/** A visualization that draws itself into an element (see `ElementRenderer`). */
export interface ElementDrawing {
  kind: "element";
  /** The same renderer for every drawing of a visualization, so the page updates rather than mounting again. */
  renderer: ElementRenderer;
  truncated: boolean;
  /** Rows not drawn as they are, and why. */
  issues?: DrawingIssue[] | undefined;
}

/**
 * What a visualization draws: Herceg chart options, a grid, a pivot, a tile
 * Novi draws, or an element the visualization draws itself. The web app
 * and exports switch on `kind`.
 */
export type Drawing = ChartDrawing | GridDrawing | PivotDrawing | TileDrawing | ElementDrawing;

/**
 * How settings stored at one version of a visualization's settings are
 * brought to the next (see `VisualizationImplementation.upgrades`).
 */
export interface SettingsUpgrade {
  /** The settings as the next version stores them. Pure: the stored ones are not changed. */
  step(stored: StoredSettings): StoredSettings;
  /**
   * Settings stored at this version and what `step` makes of each: the
   * tests every visualization is held to read each, so a step cannot
   * drift from what was stored.
   */
  examples: readonly { stored: StoredSettings; upgraded: StoredSettings }[];
}

/** What is loaded when a visualization is used: its panel, how it resolves settings, and how it draws. */
export interface VisualizationImplementation<S = unknown> {
  /**
   * The version of the shape its settings are stored in, 1 where left
   * out, stored with them (`Visualization.version`, left out for 1).
   * Changing what a stored key means raises it and adds an upgrade from
   * the version before.
   */
  settingsVersion?: number | undefined;
  /**
   * Steps from each older version to the next, by the version they read:
   * `{ 1: …, 2: … }` for settings at version 3. Settings stored at an older
   * version are brought up step by step before they are read.
   */
  upgrades?: Readonly<Record<number, SettingsUpgrade>> | undefined;
  panel: SettingsPanel;
  /** Complete settings from the stored ones and the result; never throws for stale settings. */
  resolve(columns: readonly VizColumn[], stats: ResultStats, stored: StoredSettings): Resolved<S>;
  /** What to draw. Throws a `NoviError` only when the result cannot be drawn this way at all. */
  build(input: BuildInput<S>): Drawing;
  /**
   * Settings worth drawing a result with, for the suite every visualization
   * is held to: each number of the panel with values that fit the result
   * (an end inside its values, one past them all, one its scale cannot
   * have), and the settings that change one another (a stack with each way
   * to treat missing periods, a measure moved to the other axis). The suite
   * draws every result under each of these, and under each option of the
   * panel's choices and toggles, which it reads from the panel; every
   * number of the panel is in one of these.
   */
  variations?(columns: readonly VizColumn[], stats: ResultStats): StoredSettings[];
}

/**
 * A result a visualization draws, with settings a person set: what the
 * developer gallery shows it with, and what the tests that draw every
 * registered visualization draw it with.
 */
export interface VisualizationExample {
  /** What the result is, as a person would name it ("Revenue by category"). */
  title: string;
  result: ResultSet;
  /** Settings a person set; none where left out. */
  settings?: StoredSettings | undefined;
}

/**
 * A visualization: what the picker needs at once (light, synchronous), and
 * its implementation, loaded when it is used (a dynamic `import()`, so its
 * code is not loaded until then).
 */
export interface VisualizationDefinition {
  /** Stable: stored in questions. Not "auto", which means "choose for me". */
  id: string;
  /** Its name in the picker, in English; the app translates it. */
  name: string;
  icon: VisualizationIcon;
  /** A built-in group (`GROUPS`), or one of its own, which the picker shows after them. */
  group: VisualizationGroup;
  /** The skeleton while it loads; bars when left out. */
  skeleton?: SkeletonShape | undefined;
  suitability(columns: readonly VizColumn[], stats: ResultStats): Suitability;
  load(): Promise<VisualizationImplementation>;
  /**
   * Its example (`VisualizationExample`), loaded only when asked for (a
   * dynamic `import()`), so the picker loads none of it. Every
   * visualization brings one: the gallery and the web app's tests draw it
   * on its own, so no shared sample changes when one is added.
   */
  example?(): Promise<VisualizationExample>;
}
