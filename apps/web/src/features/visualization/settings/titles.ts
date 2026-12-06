import type { Json } from "@novi/core";
import type { ColumnControl, SettingsPanel, StoredSettings } from "@novi/viz";
import { removeAt, type SettingPath, setAt, storedAt } from "../sparse.ts";
import { resolvedAt } from "./context.ts";

/**
 * Stored settings after a change at `path`, with titles kept with the
 * columns they were written for (`ColumnControl.titles`): choosing a
 * column in a picker removes the titles stored with the column it held
 * before, and writing a title while its picker chooses automatically
 * stores the column it chose, so a title never passes to another column.
 *
 * Which column a title was written for is what `before` stores, never
 * what the settings resolved to: where the stored column is gone, the
 * resolved one is a stand-in, and choosing it is choosing another column.
 * `resolved` are the complete settings before the change, read only to
 * store the column a title is written for.
 */
export function keepTitlesWithColumns(
  panel: SettingsPanel,
  before: StoredSettings,
  after: StoredSettings,
  path: SettingPath,
  resolved: unknown,
): StoredSettings {
  const [key, ...rest] = path;
  if (key === undefined || rest.length > 0) return after;
  const pickers = panel.sections.flatMap((section) =>
    section.controls.filter(
      (control): control is ColumnControl =>
        control.kind === "column" && (control.titles?.length ?? 0) > 0,
    ),
  );
  let next = after;
  const picker = pickers.find((control) => control.key === key);
  if (picker) {
    const chosen = storedAt(after, [key]);
    const held = storedAt(before, [key]);
    if (chosen === undefined || JSON.stringify(chosen) !== JSON.stringify(held)) {
      for (const title of picker.titles ?? []) next = removeAt(next, [title]);
    }
    return next;
  }
  const owner = pickers.find((control) => control.titles?.includes(key));
  if (owner && storedAt(after, [key]) !== undefined && storedAt(after, [owner.key]) === undefined) {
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
