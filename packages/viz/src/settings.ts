import type { Json } from "@novi/core";
import { isColor } from "./colors.ts";
import { columnNamed, type VizColumn } from "./columns.ts";
import type { SettingIssue, StoredSettings } from "./contracts.ts";
import type { ColumnSettings } from "./fields.ts";
import type { PanelControl, PanelSection } from "./panel.ts";

/**
 * Reading stored settings. Settings are stored sparse: only what a person
 * changed. Each read takes the stored value when it still makes sense for
 * the result and falls back to one chosen from the result otherwise; a
 * stored column that the result no longer has is dropped and reported,
 * never thrown.
 */
export class SettingsReader {
  readonly issues: SettingIssue[] = [];
  readonly columns: readonly VizColumn[];
  readonly stored: StoredSettings;

  constructor(columns: readonly VizColumn[], stored: StoredSettings) {
    this.columns = columns;
    this.stored = stored;
  }

  /** Whether a person set this setting. */
  has(key: string): boolean {
    return this.stored[key] !== undefined && this.stored[key] !== null;
  }

  /**
   * A stored value of the wrong kind, and `shown`, the value used instead.
   * Its words are the panel's (see `resolveSettings`): the setting's label
   * and what is shown, never its key or the value stored.
   */
  private wrong<T extends Json>(key: string, shown: T): T {
    this.issues.push({
      key,
      reason: "invalid",
      message: "A saved setting could not be used.",
      shown,
    });
    return shown;
  }

  /**
   * A value of the wrong kind stored for one series or column (`name`)
   * under `key`, at its control's key `at`, and the value used instead.
   */
  wrongEntry(key: string, name: string, at: string, shown: Json): void {
    this.issues.push({
      key,
      entry: { name, key: at },
      reason: "invalid",
      message: "A saved setting could not be used.",
      shown,
    });
  }

  text(key: string, fallback: string): string {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value === "string") return value;
    return this.wrong(key, fallback);
  }

  number(key: string, fallback: number | null): number | null {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value === "number" && Number.isFinite(value)) return value;
    return this.wrong(key, fallback);
  }

  boolean(key: string, fallback: boolean): boolean {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value === "boolean") return value;
    return this.wrong(key, fallback);
  }

  choice<T extends string>(key: string, options: readonly T[], fallback: T): T {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value === "string" && (options as readonly string[]).includes(value)) {
      return value as T;
    }
    return this.wrong(key, fallback);
  }

  color(key: string): string | null {
    const value = this.stored[key];
    if (value === undefined || value === null) return null;
    if (isColor(value)) return value;
    return this.wrong(key, null);
  }

  /**
   * A stored column the result no longer has: `gone` where it chose what a
   * part of the drawing shows, `dropped` where it was one of a list that
   * keeps the rest.
   */
  private gone(key: string, name: string, reason: "gone" | "dropped" = "gone"): void {
    this.issues.push({
      key,
      column: name,
      reason,
      message: "“{column}” is no longer in the results.",
    });
  }

  private unfit(key: string, name: string): void {
    this.issues.push({
      key,
      column: name,
      reason: "unfit",
      message: "{column} can no longer be used there.",
    });
  }

  /**
   * One column: the stored one when the result has it and `accept` takes
   * it, else `fallback()`. A stored null means "none" and is kept when
   * `optional`.
   */
  column(
    key: string,
    accept: (column: VizColumn) => boolean,
    fallback: () => string | null,
    optional = false,
  ): string | null {
    const value = this.stored[key];
    if (value === null && optional) return null;
    if (typeof value === "string") {
      const column = columnNamed(this.columns, value);
      if (column === undefined) this.gone(key, value);
      else if (!accept(column)) this.unfit(key, value);
      else return value;
    } else if (value !== undefined && value !== null) {
      return this.wrong(key, fallback());
    }
    return fallback();
  }

  /**
   * Several columns: those stored that the result has and `accept` takes,
   * in the stored order; `fallback()` when none are left (or fewer than `min`).
   * A list that may be empty (`min` 0) keeps the rest of its columns when
   * one is gone; any other names what a part of the drawing shows.
   */
  columnList(
    key: string,
    accept: (column: VizColumn) => boolean,
    fallback: () => string[],
    min = 1,
    max = Number.POSITIVE_INFINITY,
  ): string[] {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback().slice(0, max);
    if (!Array.isArray(value)) return this.wrong(key, fallback().slice(0, max));
    const kept: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const column = columnNamed(this.columns, entry);
      if (column === undefined) this.gone(key, entry, min === 0 ? "dropped" : "gone");
      else if (!accept(column)) this.unfit(key, entry);
      else if (!kept.includes(entry)) kept.push(entry);
    }
    if (kept.length < min) return fallback().slice(0, max);
    return kept.slice(0, max);
  }

  /** An object of entries by key (per series, per column), each read by `read`. */
  entries<T>(
    key: string,
    read: (entry: Readonly<Record<string, Json>>, name: string) => T,
  ): Record<string, T> {
    const value = this.stored[key];
    const out: Record<string, T> = {};
    if (value === undefined || value === null) return out;
    if (typeof value !== "object" || Array.isArray(value)) {
      this.wrong(key, null);
      return out;
    }
    for (const [name, entry] of Object.entries(value)) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      out[name] = read(entry, name);
    }
    return out;
  }

  /** Per-column settings (titles and displays), dropping columns the result no longer has. */
  columnSettings(key = "columns"): Record<string, ColumnSettings> {
    const all = this.entries(key, (entry, name) => {
      const settings: ColumnSettings = {};
      if (typeof entry.title === "string") settings.title = entry.title;
      else if (entry.title !== undefined && entry.title !== null) {
        this.wrongEntry(key, name, "title", columnNamed(this.columns, name)?.displayName ?? null);
      }
      const display = entry.display;
      if (
        display !== undefined &&
        display !== null &&
        typeof display === "object" &&
        !Array.isArray(display)
      ) {
        settings.display = display;
      } else if (display !== undefined && display !== null) {
        this.wrongEntry(key, name, "display", null);
      }
      return settings;
    });
    const kept: Record<string, ColumnSettings> = {};
    for (const [name, settings] of Object.entries(all)) {
      if (columnNamed(this.columns, name) === undefined) this.gone(key, name, "dropped");
      else kept[name] = settings;
    }
    return kept;
  }
}

/** What a person set for one series. */
export interface SeriesSettings {
  /** Its name in the legend and tooltips. */
  title?: string | undefined;
  /** A hex color in place of the palette's. */
  color?: string | undefined;
  /** In a combo chart: drawn as bars, a line, or an area. */
  display?: "bar" | "line" | "area" | undefined;
  /** In a combo chart: on the left or right axis. */
  axis?: "left" | "right" | undefined;
}

/** Per-series settings by series key. Series come and go with the data, so none are dropped. */
export function readSeriesSettings(
  reader: SettingsReader,
  key = "seriesSettings",
): Record<string, SeriesSettings> {
  return reader.entries(key, (entry, name) => {
    const settings: SeriesSettings = {};
    const set = (at: string) => entry[at] !== undefined && entry[at] !== null;
    if (typeof entry.title === "string") {
      if (entry.title.trim() !== "") settings.title = entry.title;
    } else if (set("title")) reader.wrongEntry(key, name, "title", null);
    if (isColor(entry.color)) settings.color = entry.color;
    else if (set("color")) reader.wrongEntry(key, name, "color", null);
    if (entry.display === "bar" || entry.display === "line" || entry.display === "area") {
      settings.display = entry.display;
    } else if (set("display")) reader.wrongEntry(key, name, "display", null);
    if (entry.axis === "left" || entry.axis === "right") settings.axis = entry.axis;
    else if (set("axis")) reader.wrongEntry(key, name, "axis", null);
    return settings;
  });
}

/** The name people see for a column: its title in the chart's settings, else its display name. */
export function columnTitle(
  columns: readonly VizColumn[],
  settings: Readonly<Record<string, ColumnSettings>>,
  name: string | null,
): string {
  if (name === null) return "";
  const title = settings[name]?.title;
  if (title !== undefined && title.trim() !== "") return title;
  return columnNamed(columns, name)?.displayName ?? name;
}

// Shared settings: what most charts offer, composed by each definition.

export type LegendPlace = "top" | "bottom" | "right" | "none";
export const LEGEND_PLACES: readonly LegendPlace[] = ["top", "bottom", "right", "none"];

/** Settings every visualization has. */
export interface CommonSettings {
  /** The card's title, drawn in exports; empty for none. */
  title: string;
  /** A sentence under the title, and the chart's accessible description. */
  description: string;
  /** Per-column titles and displays. */
  columns: Record<string, ColumnSettings>;
}

export function readCommon(reader: SettingsReader): CommonSettings {
  return {
    title: reader.text("title", ""),
    description: reader.text("description", ""),
    columns: reader.columnSettings(),
  };
}

/** Axes of charts with x and y. */
export interface AxesSettings {
  /** Axis titles; empty for none. */
  xTitle: string;
  yTitle: string;
  showXAxis: boolean;
  showYAxis: boolean;
  yScale: "linear" | "log";
  /** Fixed ends of the value axis; null for automatic. */
  yMin: number | null;
  yMax: number | null;
}

export function readAxes(
  reader: SettingsReader,
  automatic: { xTitle: string; yTitle: string },
): AxesSettings {
  return {
    xTitle: reader.text("xTitle", automatic.xTitle),
    yTitle: reader.text("yTitle", automatic.yTitle),
    showXAxis: reader.boolean("showXAxis", true),
    showYAxis: reader.boolean("showYAxis", true),
    yScale: reader.choice("yScale", ["linear", "log"] as const, "linear"),
    yMin: reader.number("yMin", null),
    yMax: reader.number("yMax", null),
  };
}

/** A goal line across the value axis. */
export interface GoalSettings {
  goal: number | null;
  goalLabel: string;
}

export function readGoal(reader: SettingsReader): GoalSettings {
  return { goal: reader.number("goal", null), goalLabel: reader.text("goalLabel", "Goal") };
}

// Shared panel sections.

export const titleSection = (): PanelSection => ({
  title: "Title",
  controls: [
    { kind: "text", key: "title", label: "Title" },
    { kind: "text", key: "description", label: "Description", multiline: true },
  ],
});

export const axesSection = (options: { yScale?: boolean; yRange?: boolean } = {}): PanelSection => {
  const controls: PanelControl[] = [
    { kind: "toggle", key: "showXAxis", label: "Show the x axis" },
    { kind: "text", key: "xTitle", label: "X axis title" },
    { kind: "toggle", key: "showYAxis", label: "Show the y axis" },
    { kind: "text", key: "yTitle", label: "Y axis title" },
  ];
  if (options.yScale !== false) {
    controls.push({
      kind: "choice",
      key: "yScale",
      label: "Y axis scale",
      options: [
        { value: "linear", label: "Linear" },
        { value: "log", label: "Logarithmic" },
      ],
      advanced: true,
    });
  }
  if (options.yRange !== false) {
    controls.push(
      { kind: "number", key: "yMin", label: "Y axis starts at", advanced: true },
      { kind: "number", key: "yMax", label: "Y axis ends at", advanced: true },
    );
  }
  return { title: "Axes", controls };
};

export const legendControl = (): PanelControl => ({
  kind: "choice",
  key: "legend",
  label: "Legend",
  options: [
    { value: "top", label: "Above" },
    { value: "bottom", label: "Below" },
    { value: "right", label: "Beside" },
    { value: "none", label: "None" },
  ],
});

export const goalControls = (): PanelControl[] => [
  { kind: "number", key: "goal", label: "Goal line" },
  {
    kind: "text",
    key: "goalLabel",
    label: "Goal label",
    default: "Goal",
    visibleWhen: { key: "goal", set: true },
  },
];

export const seriesSection = (options: { combo?: boolean } = {}): PanelSection => {
  const controls: PanelControl[] = [
    { kind: "text", key: "title", label: "Name" },
    { kind: "color", key: "color", label: "Color" },
  ];
  if (options.combo) {
    controls.push(
      {
        kind: "choice",
        key: "display",
        label: "Draw as",
        options: [
          { value: "bar", label: "Bars" },
          { value: "line", label: "Line" },
          { value: "area", label: "Area" },
        ],
      },
      {
        kind: "choice",
        key: "axis",
        label: "Axis",
        options: [
          { value: "left", label: "Left" },
          { value: "right", label: "Right" },
        ],
      },
    );
  }
  return {
    title: "Colors and names",
    controls: [{ kind: "per-series", key: "seriesSettings", label: "Series", controls }],
  };
};

export const columnsSection = (): PanelSection => ({
  title: "Column names and formats",
  controls: [
    {
      kind: "per-column",
      key: "columns",
      label: "Columns",
      controls: [
        { kind: "text", key: "title", label: "Title" },
        { kind: "format", key: "display", label: "Format" },
      ],
    },
  ],
});
