import { COLUMN_SETTINGS_KEY, type Json, type ResultSet } from "@novi/core";
import { isMeasure } from "./columns.ts";
import type { StoredSettings, VisualizationImplementation } from "./contracts.ts";
import type { Drawn } from "./draw.ts";
import { savedName } from "./notices.ts";
import { columnPickers, storedColumns } from "./panel.ts";

/** The title and description a person gave a drawing in its settings, trimmed; empty where they gave none. */
export function ownWords(settings: unknown): { title: string; description: string } {
  const text = (key: string) => {
    if (settings === null || typeof settings !== "object" || !(key in settings)) return "";
    const value = (settings as Record<string, unknown>)[key];
    return typeof value === "string" ? value.trim() : "";
  };
  return { title: text("title"), description: text("description") };
}

/** What a drawing says when it is told as a table (`asTable`). */
export interface ToldAsTable {
  title: string;
  description: string;
  /** The result columns it was drawn from, groupings before measures. */
  columns: string[];
  /** Settings of the table visualization that show those columns alone, under the drawing's names and formats. */
  settings: StoredSettings;
}

/**
 * A drawing told as a table, for a reader who cannot be shown it: the
 * columns its pickers hold (every column where it has none), each by the
 * name the drawing gives it (`savedName`: its own title, its series', or
 * its axis's), with the drawing's own title and description. `stored` are
 * the settings it was drawn from, at the implementation's version.
 */
export function asTable(
  implementation: VisualizationImplementation,
  drawn: Pick<Drawn, "settings">,
  result: Pick<ResultSet, "columns">,
  stored: StoredSettings,
): ToldAsTable {
  const resolved = (drawn.settings ?? {}) as Record<string, Json>;
  const names = new Map<string, string | undefined>();
  for (const picker of columnPickers(implementation.panel)) {
    // An axis's own title names the column it shows, also where nobody chose that column.
    const held = resolved[picker.key] ?? null;
    const context = { stored: { ...stored, [picker.key]: held } };
    for (const column of storedColumns(held))
      if (!names.has(column)) names.set(column, savedName(context, column, picker));
  }
  const held = result.columns.filter((column) => names.has(column.name));
  // In the order the pickers are declared, which is how the drawing is read.
  const order = [...names.keys()];
  const shown = (held.length > 0 ? held : [...result.columns])
    .sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))
    .sort((a, b) => Number(isMeasure(a)) - Number(isMeasure(b)))
    .map((column) => column.name);
  const own = (resolved[COLUMN_SETTINGS_KEY] ?? {}) as Record<string, Record<string, Json>>;
  return {
    ...ownWords(resolved),
    columns: shown,
    settings: {
      order: shown,
      hidden: result.columns.flatMap(({ name }) => (shown.includes(name) ? [] : [name])),
      [COLUMN_SETTINGS_KEY]: Object.fromEntries(
        shown.map((name) => {
          const title = names.get(name);
          return [name, { ...own[name], ...(title === undefined ? {} : { title }) }];
        }),
      ),
    },
  };
}
