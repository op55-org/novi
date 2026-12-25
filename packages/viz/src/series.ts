import { SERIES_SETTINGS_KEY } from "@novi/core";
import type { StoredSettings, VisualizationImplementation } from "./contracts.ts";
import { pairKey, pairOf } from "./pairs.ts";
import { columnPickers } from "./panel.ts";
import { recordByName } from "./records.ts";
import { chartKey, keyText, MARK } from "./table.ts";

/** A generated series has no data value. A tagged tuple separates it from
 * every literal label, including an empty string and the tag's own JSON. */
function storedValue(key: string): string {
  const text = keyText(key);
  if (key.startsWith(MARK) && key === text) return JSON.stringify([null, text.slice(1)]);
  return text.startsWith("[") ? JSON.stringify([text]) : text;
}

function drawingValue(value: string): string {
  if (value.startsWith("[")) {
    try {
      const tuple: unknown = JSON.parse(value);
      if (Array.isArray(tuple)) {
        if (tuple.length === 2 && tuple[0] === null && typeof tuple[1] === "string")
          return MARK + tuple[1];
        if (tuple.length === 1 && typeof tuple[0] === "string") return chartKey(tuple[0]);
      }
    } catch {
      // Ordinary text can start with a bracket.
    }
  }
  return chartKey(value);
}

function translate(key: string, value: (key: string) => string): string {
  const pair = pairOf(key);
  return pair ? pairKey(pair.measure, value(pair.value)) : value(key);
}

/** The panel at version 1 stored a chart's keys directly, including pairs.
 * A single private prefix on ordinary text identifies a raw dictionary
 * authored before escaping. Read such a dictionary as a whole. */
function upgrade(stored: StoredSettings): StoredSettings {
  const series = stored[SERIES_SETTINGS_KEY];
  if (!series || typeof series !== "object" || Array.isArray(series)) return stored;
  const raw = Object.keys(series).some((key) => {
    const text = pairOf(key)?.value ?? key;
    return (
      text.startsWith(MARK) &&
      keyText(text) === text &&
      !["(empty)", "(empty)→", "Other"].includes(text.slice(1))
    );
  });
  if (raw) return stored;
  return {
    ...stored,
    [SERIES_SETTINGS_KEY]: Object.fromEntries(
      Object.entries(series).map(([key, entry]) => [translate(key, storedValue), entry]),
    ),
  };
}

/** The boundary of a built-in drawing whose series are a grouping's values.
 * Keep the resolved settings raw for the panel, translating only while building. */
export function withValueSeries(
  implementation: VisualizationImplementation,
): VisualizationImplementation {
  const owners = columnPickers(implementation.panel).filter((picker) =>
    picker.owns?.includes(SERIES_SETTINGS_KEY),
  );
  if (!owners.length) return implementation;
  return {
    ...implementation,
    settingsVersion: implementation.settingsVersion ?? 2,
    upgrades: {
      ...implementation.upgrades,
      1: {
        step: upgrade,
        examples: [
          {
            stored: { seriesSettings: { [MARK + MARK + "a"]: { title: "A" } } },
            upgraded: { seriesSettings: { [MARK + "a"]: { title: "A" } } },
          },
        ],
      },
    },
    build(input) {
      const settings = input.settings as Record<string, unknown>;
      if (!owners.some((picker) => settings[picker.key] != null))
        return implementation.build(input);
      const stored = settings[SERIES_SETTINGS_KEY];
      if (!stored || typeof stored !== "object") return implementation.build(input);
      const seriesSettings = recordByName(
        Object.entries(stored).map(([key, entry]) => [translate(key, drawingValue), entry]),
      );
      const drawing = implementation.build({ ...input, settings: { ...settings, seriesSettings } });
      if (drawing.kind !== "chart") return drawing;
      return {
        ...drawing,
        series: drawing.series.map((series) => {
          const settingKey = translate(series.key, storedValue);
          return settingKey === series.key ? series : { ...series, settingKey };
        }),
      };
    },
  };
}
