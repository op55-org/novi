import {
  COLUMN_SETTINGS_KEY,
  columnHint,
  type Json,
  SERIES_SETTINGS_KEY,
  type SeriesAxis,
  seriesAxisSchema,
} from "@novi/core";
import { isColor } from "./colors.ts";
import { columnNamed, isMeasure, type VizColumn } from "./columns.ts";
import type { SettingIssue, StoredSettings } from "./contracts.ts";
import type { ColumnSettings } from "./fields.ts";
import { measureNames, savedName } from "./names.ts";
import {
  apartKeys,
  type PanelControl,
  type PanelSection,
  type SettingsPanel,
  storedColumns,
} from "./panel.ts";
import { ownValue, recordByName } from "./records.ts";

/** What a column a picker lacks and the one read in its place are called (`SettingsReader.moved`). */
export interface MemberMoved {
  column: string;
  instead: string;
}

/**
 * Reading stored settings. Settings are stored sparse: only what a person
 * changed. Each read takes the stored value when it still makes sense for
 * the result and falls back to one chosen from the result otherwise; a
 * stored column that the result no longer has is dropped and reported,
 * never thrown.
 *
 * Given the panel, it keeps its pickers apart (`ColumnControl.apartFrom`):
 * pickers are read in the order `resolve` reads them, and a column one of
 * them holds is not taken by another apart from it. A stored choice of
 * such a column is refused and said; an automatic one is offered `free`,
 * which also passes over a column a picker read later stores, so that a
 * person's choice outranks an automatic one.
 */
export class SettingsReader {
  readonly issues: SettingIssue[] = [];
  readonly columns: readonly VizColumn[];
  readonly stored: StoredSettings;
  private readonly panel: SettingsPanel | undefined;
  /** The columns each picker read so far holds, by its key. */
  private readonly held = new Map<string, readonly string[]>();

  constructor(columns: readonly VizColumn[], stored: StoredSettings, panel?: SettingsPanel) {
    this.columns = columns;
    this.stored = stored;
    this.panel = panel;
  }

  /**
   * What the pickers apart from `key` hold: each column a picker read
   * before it holds, by that picker's key, and the columns those not yet
   * read store.
   */
  private apart(key: string): { taken: Map<string, string>; claimed: Set<string> } {
    const taken = new Map<string, string>();
    const claimed = new Set<string>();
    if (this.panel === undefined) return { taken, claimed };
    for (const other of apartKeys(this.panel, key)) {
      const held = this.held.get(other);
      if (held !== undefined) for (const name of held) taken.set(name, other);
      else for (const name of storedColumns(this.stored[other])) claimed.add(name);
    }
    return { taken, claimed };
  }

  /** A stored column another picker apart from this one holds, which this one gives up. */
  private shared(key: string, name: string, heldBy: string): void {
    this.issues.push({
      key,
      column: name,
      reason: "unfit",
      heldBy,
      message: "{setting} and {other} cannot both be {column}.",
    });
  }

  /** Records what a picker holds and returns it. */
  private holding<T extends string | null | string[]>(key: string, chosen: T): T {
    this.held.set(key, chosen === null ? [] : typeof chosen === "string" ? [chosen] : chosen);
    return chosen;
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

  /**
   * A number. Given the panel, one its control would not take (below its
   * least, above its greatest, or not whole where it takes whole numbers)
   * is brought to the nearest it takes, and said.
   */
  number(key: string, fallback: number | null): number | null {
    const value = this.stored[key];
    if (value === undefined || value === null) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value)) return this.wrong(key, fallback);
    const control = this.panel === undefined ? undefined : numberControl(this.panel, key);
    if (control === undefined) return value;
    let kept = control.integer === true ? Math.round(value) : value;
    if (control.min !== undefined) kept = Math.max(control.min, kept);
    if (control.max !== undefined) kept = Math.min(control.max, kept);
    return kept === value ? value : this.wrong(key, kept);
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
   * One of `names`, the columns a picker holds, stored by name
   * (`MemberControl`): the stored one while the picker holds it, else the
   * first, or null where it holds none. What was set for a column it no
   * longer holds is then read for another, which `moved` names for the
   * drawing to say, where it draws it so.
   */
  member(key: string, names: readonly string[]): string | null {
    const value = this.stored[key];
    const first = names[0] ?? null;
    if (value === undefined || value === null) return first;
    if (typeof value !== "string") return this.wrong(key, first);
    return names.includes(value) ? value : first;
  }

  /**
   * The names of a column stored for `member` that the picker lacks and of
   * the one read in its place; null where it holds the one stored, or
   * none. They are the names the chart gives what the picker holds, in its
   * order, and after them the result's other measures, so no two are one
   * name. `title` is what the chart calls a column of the result.
   */
  moved(
    key: string,
    names: readonly string[],
    title: (column: string) => string,
  ): MemberMoved | null {
    const column = this.stored[key];
    const [instead] = names;
    if (typeof column !== "string" || instead === undefined || names.includes(column)) return null;
    const others = this.columns.filter(isMeasure).map(({ name }) => name);
    const apart = measureNames([...new Set([...names, ...others, column])], (name) =>
      columnNamed(this.columns, name) === undefined
        ? (savedName({ stored: this.stored }, name) ?? columnHint(name) ?? "Missing column")
        : title(name),
    );
    return { column: apart.get(column) ?? column, instead: apart.get(instead) ?? instead };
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

  /** What of a stored list was not taken as it is, in words of its own. */
  private untaken(
    key: string,
    message: string,
    about: Pick<SettingIssue, "column" | "values">,
  ): void {
    this.issues.push({ key, reason: "unmet", message, ...about });
  }

  /**
   * One column: the stored one when the result has it, `accept` takes it,
   * and no picker apart from it holds it; else `fallback(free)`, where
   * `free` passes the columns no picker apart from it holds or stores (the
   * first `accept` takes, where there is no `fallback`). A stored null
   * means "none" and is kept when `optional`.
   */
  column(
    key: string,
    accept: (column: VizColumn) => boolean,
    fallback: (free: (column: VizColumn) => boolean) => string | null = (free) =>
      this.columns.find((column) => accept(column) && free(column))?.name ?? null,
    optional = false,
  ): string | null {
    const value = this.stored[key];
    const { taken, claimed } = this.apart(key);
    const free = (column: VizColumn) => !taken.has(column.name) && !claimed.has(column.name);
    const automatic = () => {
      const chosen = fallback(free);
      return chosen !== null && taken.has(chosen) ? null : chosen;
    };
    if (value === null && optional) return this.holding(key, null);
    if (typeof value === "string") {
      const column = columnNamed(this.columns, value);
      const heldBy = taken.get(value);
      if (column === undefined) this.gone(key, value);
      else if (heldBy !== undefined) this.shared(key, value, heldBy);
      else if (!accept(column)) this.unfit(key, value);
      else return this.holding(key, value);
    } else if (value !== undefined && value !== null) {
      return this.holding(key, this.wrong(key, automatic()));
    }
    return this.holding(key, automatic());
  }

  /**
   * Several columns: those stored that the result has and `accept` takes,
   * in the stored order; `fallback()` when none are left (or fewer than `min`).
   * A list that may be empty (`min` 0) keeps the rest of its columns when
   * one is gone; any other names what a part of the drawing shows. What of
   * the list is not taken is said: a column stored twice, those past
   * `max`, and a list of too few, in whose place others are drawn.
   */
  columnList(
    key: string,
    accept: (column: VizColumn) => boolean,
    fallback: (free: (column: VizColumn) => boolean) => string[],
    min = 1,
    max = Number.POSITIVE_INFINITY,
  ): string[] {
    const value = this.stored[key];
    const { taken, claimed } = this.apart(key);
    const free = (column: VizColumn) => !taken.has(column.name) && !claimed.has(column.name);
    const automatic = () =>
      this.holding(
        key,
        fallback(free)
          .filter((name) => !taken.has(name))
          .slice(0, max),
      );
    if (value === undefined || value === null) return automatic();
    if (!Array.isArray(value)) return this.wrong(key, automatic());
    const kept: string[] = [];
    const twice = new Set<string>();
    const said = this.issues.length;
    let unnamed = false;
    for (const entry of value) {
      if (typeof entry !== "string") {
        unnamed = true;
        continue;
      }
      const column = columnNamed(this.columns, entry);
      const heldBy = taken.get(entry);
      if (column === undefined) this.gone(key, entry, min === 0 ? "dropped" : "gone");
      else if (heldBy !== undefined) this.shared(key, entry, heldBy);
      else if (!accept(column)) this.unfit(key, entry);
      else if (!kept.includes(entry)) kept.push(entry);
      else twice.add(entry);
    }
    const unsaid = this.issues.length === said && !unnamed;
    for (const column of twice) {
      this.untaken(key, "{setting}: {column} is chosen twice and used once.", { column });
    }
    for (const column of kept.slice(max)) {
      const message = "{setting}: {column} is left out; no more than {limit} can be used.";
      this.untaken(key, message, { column, values: { limit: max } });
    }
    // Where a column is gone or does not fit, that is why there are too few.
    if (value.length > 0 && kept.length < min && unsaid) {
      const message = "{setting}: at least {least} are needed; those that fit are drawn.";
      this.untaken(key, message, { values: { least: min } });
    }
    const chosen = kept.length < min ? automatic() : this.holding(key, kept.slice(0, max));
    // An entry that names no column is left out, and said with what is shown.
    if (unnamed) this.wrong(key, chosen);
    return chosen;
  }

  /** An object of entries by key (per series, per column), each read by `read`. */
  entries<T>(
    key: string,
    read: (entry: Readonly<Record<string, Json>>, name: string) => T,
  ): Record<string, T> {
    const value = this.stored[key];
    const out = recordByName<T>();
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
  columnSettings(): Record<string, ColumnSettings> {
    const key = COLUMN_SETTINGS_KEY;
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
    const kept = recordByName<ColumnSettings>();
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
  /** A measure's value axis in a combined chart or a line chart. */
  axis?: SeriesAxis | undefined;
}

/** Per-series settings by series key. Series come and go with the data, so none are dropped. */
export function readSeriesSettings(reader: SettingsReader): Record<string, SeriesSettings> {
  const key = SERIES_SETTINGS_KEY;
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
    if (set("axis")) {
      const axis = seriesAxisSchema.safeParse(entry.axis);
      if (axis.success) settings.axis = axis.data;
      else reader.wrongEntry(key, name, "axis", null);
    }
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
  const title = ownValue(settings, name)?.title;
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

/** A goal line across the value axis of the measure it is for. */
export interface GoalSettings {
  goal: number | null;
  goalLabel: string;
  /**
   * The measure the goal is for, by its column's name: the line reads on
   * that measure's axis. The first where none is stored or the stored one
   * is no longer drawn. Null on a chart whose measures all read on one
   * axis, where a goal is that axis'.
   */
  goalFor: string | null;
  /** A goal set for a measure the chart does not draw, and the one it reads on, by name (`SettingsReader.moved`). */
  goalMoved: MemberMoved | null;
}

/**
 * A chart's goal. `measures` are the chart's, in its order, `title` is
 * what it calls one of the result's, and `apart` says whether they can read
 * on different axes; where they cannot, the goal is for no one of them. A
 * goal set for a measure the chart does not draw reads on another, on
 * every chart: it stays set for that measure, and is drawn for it again
 * once the chart draws it. `goalOf` says so, where it draws the goal.
 */
export function readGoal(
  reader: SettingsReader,
  measures: readonly string[],
  title: (measure: string) => string,
  apart = false,
): GoalSettings {
  const goal = reader.number("goal", null);
  const goalFor = reader.member("goalFor", measures);
  const goalMoved = reader.moved("goalFor", measures, title);
  return {
    goal,
    goalLabel: reader.text("goalLabel", "Goal"),
    goalFor: apart ? goalFor : null,
    goalMoved,
  };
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

/** The titles of a chart's two axes, where nothing else of them can be set. */
export const axisTitlesSection = (): PanelSection => ({
  title: "Axes",
  controls: [
    { kind: "text", key: "xTitle", label: "X axis title" },
    { kind: "text", key: "yTitle", label: "Y axis title" },
  ],
});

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

/**
 * A goal's controls. `measures` is the key of the picker holding the
 * chart's measures where they can read on different axes: the goal is
 * then asked which it is for.
 */
export const goalControls = (measures?: string): PanelControl[] => [
  { kind: "number", key: "goal", label: "Goal line" },
  ...(measures === undefined
    ? []
    : [
        {
          kind: "member" as const,
          key: "goalFor",
          label: "Goal for",
          of: measures,
          visibleWhen: { key: "goal", set: true as const },
        },
      ]),
  {
    kind: "text",
    key: "goalLabel",
    label: "Goal label",
    default: "Goal",
    visibleWhen: { key: "goal", set: true },
  },
];

/**
 * Each series' name and color; a combined chart's way of drawing each
 * measure (`combo`), and the axis it stands on (`combo`, or `axis` for
 * lines of several measures).
 */
export const seriesSection = (options: { combo?: boolean; axis?: boolean } = {}): PanelSection => {
  const controls: PanelControl[] = [
    { kind: "text", key: "title", label: "Name" },
    { kind: "color", key: "color", label: "Color" },
  ];
  if (options.combo) {
    controls.push({
      kind: "choice",
      key: "display",
      label: "Draw as",
      options: [
        { value: "bar", label: "Bars" },
        { value: "line", label: "Line" },
        { value: "area", label: "Area" },
      ],
    });
  }
  if (options.combo || options.axis) {
    controls.push({
      kind: "choice",
      key: "axis",
      label: "Axis",
      options: [
        { value: "left", label: "Left" },
        { value: "right", label: "Right" },
        { value: "own", label: "Its own" },
      ],
    });
  }
  return {
    title: "Colors and names",
    controls: [{ kind: "per-series", key: SERIES_SETTINGS_KEY, label: "Series", controls }],
  };
};

export const columnsSection = (): PanelSection => ({
  title: "Column names and formats",
  controls: [
    {
      kind: "per-column",
      key: COLUMN_SETTINGS_KEY,
      label: "Columns",
      controls: [
        { kind: "text", key: "title", label: "Title" },
        { kind: "format", key: "display", label: "Format" },
      ],
    },
  ],
});

/** The number control of a panel that stores a key, at the top of a section. */
function numberControl(
  panel: SettingsPanel,
  key: string,
): Extract<PanelControl, { kind: "number" }> | undefined {
  for (const section of panel.sections) {
    for (const control of section.controls) {
      if (control.kind === "number" && control.key === key) return control;
    }
  }
  return undefined;
}
