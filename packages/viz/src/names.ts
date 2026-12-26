import { COLUMN_SETTINGS_KEY, type Json, SERIES_SETTINGS_KEY } from "@novi/core";
import type { StoredSettings } from "./contracts.ts";
import { columnPickers, type PanelControl, type SettingsPanel } from "./panel.ts";
import { ownValue } from "./records.ts";

/**
 * A name told apart from others: the title itself where it is free, else
 * the first of "Sales (2)", "Sales (3)" that is.
 */
export function numberedName(title: string, taken: (name: string) => boolean): string {
  let name = title;
  for (let next = 2; taken(name); next++) name = `${title} (${next})`;
  return name;
}

/**
 * The names a chart's measures are told apart by, in its order: each its
 * title, numbered where one before it has the same. An axis of a measure's
 * own, the choice of whose a goal is, and what is said of a goal all name a
 * measure so.
 */
export function measureNames(
  measures: readonly string[],
  title: (measure: string) => string,
): Map<string, string> {
  const names = new Map<string, string>();
  const taken = new Set<string>();
  for (const measure of measures) {
    const name = numberedName(title(measure).trim() || measure, (each) => taken.has(each));
    taken.add(name);
    names.set(measure, name);
  }
  return names;
}

/**
 * The name a column was saved under, as a person saw it: its own title
 * (`columns`), its series' title (`seriesSettings`, where measures are the
 * series), or a title its picker alone owns where it chose that column
 * alone: a title of a comparison's two sides is neither's name.
 */
export function savedName(
  { stored, panel }: { stored: StoredSettings; panel?: SettingsPanel },
  column: string,
  control?: PanelControl,
): string | undefined {
  const text = (value: Json | undefined): string | undefined =>
    typeof value === "string" && value.trim() !== "" ? value : undefined;
  const entry = (key: string): Record<string, Json> | undefined => {
    const settings = stored[key];
    if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return;
    const own = ownValue(settings, column);
    return own !== null && typeof own === "object" && !Array.isArray(own) ? own : undefined;
  };
  const own = text(entry(COLUMN_SETTINGS_KEY)?.title) ?? text(entry(SERIES_SETTINGS_KEY)?.title);
  if (own !== undefined || control?.kind !== "column") return own;
  const chosen = stored[control.key];
  const alone =
    chosen === column || (Array.isArray(chosen) && chosen.length === 1 && chosen[0] === column);
  if (!alone) return undefined;
  for (const key of control.owns ?? []) {
    const title = text(stored[key]);
    const owners = panel ? columnPickers(panel).filter(({ owns }) => owns?.includes(key)) : [];
    if (title !== undefined && owners.length < 2) return title;
  }
  return undefined;
}
