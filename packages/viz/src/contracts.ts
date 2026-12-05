import type { ClickedValue, Json, ResultSet } from "@novi/core";
import type { ChartConfig, ItemTarget } from "herceg";
import type { FieldRule } from "herceg/fields";
import type { VizColumn } from "./columns.ts";
import type { GridColumnDescription } from "./grid.ts";
import type { SettingsPanel } from "./panel.ts";
import type { ResultStats } from "./stats.ts";
import type { HercegTable } from "./table.ts";
import type { Appearance } from "./theme.ts";

/**
 * The contracts of a visualization: what the picker reads at once, what
 * is loaded when a visualization is used, what it is given to draw, and
 * what it returns.
 */

/** The picker's groups, in the order it shows them. */
export const VISUALIZATION_GROUPS = [
  "tables",
  "numbers",
  "time-and-comparison",
  "part-of-whole",
  "distribution-and-relation",
  "flow-and-other",
] as const;
export type VisualizationGroup = (typeof VISUALIZATION_GROUPS)[number];

/**
 * How well a visualization fits a result. A fit has a score from 0 to 1
 * (the picker shows the best first); a misfit says why in words a person
 * can act on ("Needs a number to measure").
 */
export type Suitability = { fits: true; score: number } | { fits: false; reason: string };

/** Where and how a drawing is shown. */
export interface VizContext {
  /** The zone times are written in: the result's, so everyone sees the same bars. */
  timeZone: string;
  /** BCP 47 locale numbers and dates are written in. */
  locale: string;
  /** The size it is drawn at, in CSS pixels. */
  width: number;
  height: number;
  /** In the app, where people hover and click, or output without a page (exports). */
  mode: "interactive" | "static";
  /** Follow the page's light or dark mode, or draw in one. Static output needs one. */
  theme: Appearance;
}

/** Settings as stored: only what a person changed, by key. */
export type StoredSettings = Readonly<Record<string, Json>>;

/** A stored setting that was left out, and why. */
export interface SettingIssue {
  key: string;
  /** The column it named, when it named one the result no longer has. */
  column?: string | undefined;
  message: string;
}

/** Complete settings: what was stored and still makes sense, the rest chosen from the result. */
export interface Resolved<S> {
  settings: S;
  issues: SettingIssue[];
}

/** What `build` draws from. */
export interface BuildInput<S> {
  result: ResultSet;
  /** `toHercegTable(result)`. */
  table: HercegTable;
  /** `fieldRules(result.columns, settings.columns)`. */
  fields: FieldRule[];
  stats: ResultStats;
  settings: S;
  context: VizContext;
}

/** A series a chart draws, as its legend and its per-series settings name it. */
export interface SeriesInfo {
  /** Its key in per-series settings: the series value, or the measure's column name. */
  key: string;
  label: string;
  color: string;
}

/** What a chart's mark draws, so a click on one of its items can be read. */
export interface MarkInfo {
  /** The table the mark draws: the result's, or one reshaped from it with the same column names. */
  table: HercegTable;
  /** The result columns its items stand for: groupings first, then measures. */
  dimensions: readonly string[];
  measures: readonly string[];
  /**
   * For marks that reshaped the data in a way Herceg's click cannot
   * describe: the values an item stands for, or undefined to read it as
   * any other.
   */
  click?: ((target: ItemTarget) => ClickedValue[] | undefined) | undefined;
}

/** Herceg chart options, without a size: the page's container or an export gives it. */
export interface ChartDrawing {
  kind: "chart";
  options: ChartConfig;
  /** The series drawn, in legend order. */
  series: SeriesInfo[];
  /** The marks drawn, by their `id`. */
  marks: Readonly<Record<string, MarkInfo>>;
  /**
   * The time column along the x axis, where brushing across the plot
   * selects a range of it (read with a `BrushClick`); absent where a brush
   * would mean nothing.
   */
  brush?: string | undefined;
  truncated: boolean;
}

/** A table of the result's rows: what the web app makes a Herceg grid model of (see `gridModelOptions`). */
export interface GridDrawing {
  kind: "grid";
  /** Every column in the order shown, hidden ones included. */
  columns: GridColumnDescription[];
  fields: FieldRule[];
  timeZone: string;
  locale: string;
  /** Aggregates the totals row shows, by column name; null for no totals row. */
  totals: Record<string, "sum" | "count"> | null;
  rowCount: number;
  /** Whether rows were cut short: the app says so, and sorts by asking again. */
  truncated: boolean;
}

/** A crosstab of one grouping by another (see `pivotModelOptions`). */
export interface PivotDrawing {
  kind: "pivot";
  /** The grouping whose values are the rows. */
  rows: string;
  /** The grouping whose values become columns. */
  pivot: string;
  /** The measures in each cell, with their titles. */
  measures: { column: string; title: string }[];
  /** A totals row and column; only for measures that add up. */
  totals: boolean;
  fields: FieldRule[];
  timeZone: string;
  locale: string;
  truncated: boolean;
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
}

/** What a visualization draws: a closed union the web app and exports switch on. */
export type Drawing = ChartDrawing | GridDrawing | PivotDrawing | TileDrawing;

/** What is loaded when a visualization is used: its panel, how it resolves settings, and how it draws. */
export interface VisualizationImplementation<S = unknown> {
  panel: SettingsPanel;
  /** Complete settings from the stored ones and the result; never throws for stale settings. */
  resolve(columns: readonly VizColumn[], stats: ResultStats, stored: StoredSettings): Resolved<S>;
  /** What to draw. Throws a `NoviError` only when the result cannot be drawn this way at all. */
  build(input: BuildInput<S>): Drawing;
}

/**
 * A visualization: what the picker needs at once (light, synchronous), and
 * its implementation, loaded when it is used.
 */
export interface VisualizationDefinition {
  /** Stable: stored in questions. */
  id: string;
  name: string;
  /** A Lucide icon's name ("chart-line"). */
  icon: string;
  group: VisualizationGroup;
  suitability(columns: readonly VizColumn[], stats: ResultStats): Suitability;
  load(): Promise<VisualizationImplementation>;
}
