import type { Json, ResultSet } from "@novi/core";
import {
  ownValue,
  type PanelState,
  type ResultStats,
  type SeriesInfo,
  type SettingsPanel,
  type StoredSettings,
  type VizResources,
} from "@novi/viz";
import type { SettingPath } from "../sparse.ts";

/** What every control of the panel reads and writes through. */
/** What one field edits of a setting that holds more (a list of bands, a format). */
export interface HeldPart {
  /** The values the field writes, by their paths in the setting. */
  values: readonly SettingPath[];
  /** The whole setting as its control writes it, where that can differ from what is stored. */
  written?: Json | undefined;
}

export interface PanelContext {
  resources?: VizResources;
  settingHelp?: PanelState["settingHelp"];
  result: ResultSet;
  /** Includes output positions from the full result for repeated headings. */
  labels: ReadonlyMap<string, string>;
  /** The result's statistics: what a picker offers may depend on its values. */
  stats: ResultStats;
  /** The visualization's panel: what its pickers offer depends on one another (`offeredColumns`). */
  panel: SettingsPanel;
  /** The settings as stored: sparse. */
  stored: StoredSettings;
  /** The complete settings the visualization draws with, from `resolve`. */
  resolved: unknown;
  /** The series drawn, for settings repeated per series. */
  series: readonly SeriesInfo[];
  set: (path: SettingPath, value: Json) => void;
  reset: (path: SettingPath) => void;
  /**
   * Holds the setting at a path as it is, or the part of it one field
   * edits. What it returns puts that back into the settings as they are by
   * then, and leaves what else was set, in the same setting too.
   */
  hold: (path: SettingPath, part?: HeldPart) => () => void;
}

/** The value at a path of resolved settings (plain objects), or undefined. */
export function resolvedAt(resolved: unknown, path: SettingPath): unknown {
  let value = resolved;
  for (const key of path) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    value = ownValue(value as Record<string, unknown>, key);
  }
  return value;
}

/** The panel over its result, as the visualization's own rules read it (`shownWhen`, `offeredColumns`). */
export function panelState(context: PanelContext): PanelState {
  return {
    panel: context.panel,
    resources: context.resources,
    settingHelp: context.settingHelp,
    columns: context.result.columns,
    stats: context.stats,
    stored: context.stored,
    resolved: (key) => resolvedAt(context.resolved, [key]),
  };
}

/** A choice's value as the strings selects and radio buttons hold. */
export const token = (value: string | number | boolean | null): string => JSON.stringify(value);
