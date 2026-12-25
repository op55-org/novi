import type { Json } from "@novi/core";
import { ownValue, type StoredSettings } from "@novi/viz";

/**
 * Editing stored settings, which stay sparse: a setting is stored only
 * while someone has changed it, and putting it back to automatic removes
 * its key. Settings repeated per series or per column live under a key by
 * name (`seriesSettings.Books.color`, `columns.total.display`); a path
 * names one, and an object left empty is removed with it.
 */
export type SettingPath = readonly string[];

type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);

/** The stored value at a path; undefined where nothing is stored. */
export function storedAt(settings: StoredSettings, path: SettingPath): Json | undefined {
  let value: Json | undefined = settings as JsonObject;
  for (const key of path) {
    if (!isObject(value)) return undefined;
    value = ownValue(value, key);
  }
  return value;
}

/** Whether someone changed the setting at a path, or any setting under it. */
export function isChanged(settings: StoredSettings, path: SettingPath): boolean {
  return storedAt(settings, path) !== undefined;
}

/** Settings with the value at a path stored, making the objects on the way. */
export function setAt(settings: StoredSettings, path: SettingPath, value: Json): StoredSettings {
  const [key, ...rest] = path;
  if (key === undefined) return settings;
  if (rest.length === 0) return { ...settings, [key]: value };
  const inner = storedAt(settings, [key]);
  return { ...settings, [key]: setAt(isObject(inner) ? inner : {}, rest, value) as JsonObject };
}

/**
 * Settings without the value at a path: back to automatic. Objects the
 * removal leaves empty go too, so nothing empty is stored.
 */
export function removeAt(settings: StoredSettings, path: SettingPath): StoredSettings {
  const [key, ...rest] = path;
  if (key === undefined || !Object.hasOwn(settings, key)) return settings;
  const copy: Record<string, Json> = { ...settings };
  if (rest.length === 0) {
    delete copy[key];
    return copy;
  }
  const inner = copy[key];
  if (!isObject(inner)) return settings;
  const next = removeAt(inner, rest);
  if (next === inner) return settings;
  if (Object.keys(next).length === 0) delete copy[key];
  else copy[key] = next as JsonObject;
  return copy;
}

/**
 * A visualization as a question or a card stores it: its type, its sparse
 * settings, and the version they are stored at, left out for 1.
 */
export function storedVisualization(
  type: string,
  settings: StoredSettings,
  version: number | undefined,
): { type: string; settings: StoredSettings; version?: number } {
  return version === undefined || version === 1 ? { type, settings } : { type, settings, version };
}
