import type { Json } from "@novi/core";
import type { ColumnControl, SettingsPanel, StoredSettings } from "@novi/viz";
import { removeAt, type SettingPath, setAt, storedAt } from "../sparse.ts";
import { resolvedAt } from "./context.ts";

/**
 * Stored settings after a change at `path`, with what was written for a
 * column kept with that column (`ColumnControl.owns`: a title, the settings
 * of each series its values name): choosing a column in a picker removes
 * what was stored with the column it held before, and writing such a
 * setting while its picker chooses automatically stores the column it
 * chose, so nothing written for one column passes to another. A setting
 * several pickers own stores the column of each that holds one: a title of
 * a comparison is of both its sides.
 *
 * Which column a setting was written for is what `before` stores, never
 * what the settings resolved to: where the stored column is gone, the
 * resolved one is a stand-in, and choosing it is choosing another column.
 * `resolved` are the complete settings before the change, read only to
 * store the column a setting is written for.
 */
export function keepOwnedWithColumns(
  panel: SettingsPanel,
  before: StoredSettings,
  after: StoredSettings,
  path: SettingPath,
  resolved: unknown,
): StoredSettings {
  const [key, ...rest] = path;
  if (key === undefined) return after;
  const pickers = panel.sections.flatMap((section) =>
    section.controls.filter(
      (control): control is ColumnControl =>
        control.kind === "column" && (control.owns?.length ?? 0) > 0,
    ),
  );
  let next = after;
  const picker = rest.length === 0 ? pickers.find((control) => control.key === key) : undefined;
  if (picker) {
    const chosen = storedAt(after, [key]);
    const held = storedAt(before, [key]);
    if (chosen === undefined || JSON.stringify(chosen) !== JSON.stringify(held)) {
      for (const owned of picker.owns ?? []) next = removeAt(next, [owned]);
    }
    return next;
  }
  // Written for the column chosen: keep that column chosen. Where it chooses
  // none (series that are measures), the setting is each measure's own.
  if (storedAt(after, [key]) === undefined) return next;
  for (const owner of pickers) {
    if (!owner.owns?.includes(key) || storedAt(after, [owner.key]) !== undefined) continue;
    const column = resolvedAt(resolved, [owner.key]);
    if (isColumns(column)) next = setAt(next, [owner.key], column);
  }
  return next;
}

/** A column's name, or a list of them, as a picker stores it. */
function isColumns(value: unknown): value is Json {
  return (
    typeof value === "string" ||
    (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string"))
  );
}
