import { COLUMN_SETTINGS_KEY, type Json, type ResultSet } from "@novi/core";
import type {
  Resolved,
  SettingIssue,
  StoredSettings,
  VisualizationImplementation,
} from "./contracts.ts";
import { type ColumnSettings, fieldRulesWithIssues } from "./fields.ts";
import { writeSettingIssues } from "./notices.ts";
import { columnPickers } from "./panel.ts";
import type { ResultStats } from "./stats.ts";
import { english, type Translate } from "./words.ts";

/*
 * What stored settings come to for a result, without drawing it. Apart
 * from `draw.ts`, which holds Herceg's renderer: a page that shows the
 * settings panel loads this with itself, and what draws when it draws.
 */

/**
 * A visualization's complete settings for a result: `resolve`, with what
 * was written for a column read only for that column. Settings a column
 * picker owns (`ColumnControl.owns`: its titles, and the settings per
 * series where its values are the series) belong to the column it stored;
 * where it draws another (the stored one is gone, or cannot be used
 * there, and one is chosen in its place), they are not read. Where it
 * stored nothing, they belong to the column it chooses, as settings saved
 * before a picker kept its column did.
 *
 * Its issues are written for a person in `say`'s words (English where
 * left out): what it could not use as saved, a format refused among them,
 * named as the panel names it.
 */
export function resolveSettings(
  implementation: VisualizationImplementation,
  columns: ResultSet["columns"],
  stats: ResultStats,
  stored: StoredSettings,
  say: Translate = english(),
): Resolved<unknown> {
  const first = implementation.resolve(columns, stats, stored);
  const strays = new Set<string>();
  for (const picker of columnPickers(implementation.panel)) {
    const own = stored[picker.key];
    if (own === undefined || sameChoice(own, chosenOf(first.settings, picker.key))) continue;
    for (const key of picker.owns ?? []) if (stored[key] !== undefined) strays.add(key);
  }
  const kept = Object.fromEntries(Object.entries(stored).filter(([key]) => !strays.has(key)));
  // The issues are the first reading's: they say why the column was not drawn.
  const settings =
    strays.size === 0 ? first.settings : implementation.resolve(columns, stats, kept).settings;
  // A format the drawing cannot use for its column's kind is left out.
  const formats = fieldRulesWithIssues(columns, columnSettingsOf(settings)).issues;
  const issues: SettingIssue[] = [
    ...first.issues,
    ...formats.map((issue) => ({
      key: COLUMN_SETTINGS_KEY,
      column: issue.column,
      reason: "invalid" as const,
      message:
        issue.source === "settings"
          ? "The saved format cannot be used for {column}; its usual format is shown."
          : "The format {column} has in the data model cannot be used; its usual format is shown.",
    })),
  ];
  return {
    settings,
    issues: writeSettingIssues(issues, { panel: implementation.panel, columns, stored, say }),
  };
}

/** What resolved settings hold for a key, as a column picker would store it. */
function chosenOf(settings: unknown, key: string): unknown {
  return settings !== null && typeof settings === "object" && key in settings
    ? (settings as Record<string, unknown>)[key]
    : undefined;
}

/** Whether a picker's stored choice is what it resolved to: the same column, or columns in order. */
function sameChoice(stored: Json, resolved: unknown): boolean {
  return JSON.stringify(stored) === JSON.stringify(resolved ?? null);
}

/** The per-column settings resolved settings carry, if any. */
export function columnSettingsOf(settings: unknown): Record<string, ColumnSettings> | undefined {
  if (settings === null || typeof settings !== "object" || !(COLUMN_SETTINGS_KEY in settings))
    return undefined;
  const columns = settings.columns;
  return columns !== null && typeof columns === "object"
    ? (columns as Record<string, ColumnSettings>)
    : undefined;
}
