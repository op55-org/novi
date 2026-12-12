import type { GridColumn } from "herceg/grid";

/** A column's name in the grid: its id, else its field. */
const keyOf = (column: GridColumn): string => column.id ?? column.field ?? "";

/**
 * The columns a grid takes when the drawing it shows is given anew (a
 * Refresh, a setting changed), keeping what the person did to it. `before`
 * is what the grid was last given, `next` what it is given now, and
 * `current` the grid's columns as the person left them (moved, resized,
 * pinned, hidden).
 *
 * - A column's width, pin, and hiding stay as the person left them unless
 *   the drawing itself changed that one (a saved width, a column hidden in
 *   the settings): then the drawing's wins. Everything else of a column
 *   (its title, its totals, its colors) is the drawing's.
 * - The columns keep the person's order unless the drawing reordered the
 *   columns it had: then the drawing's order wins. A column that came is
 *   placed after the one before it in the drawing; one that went leaves.
 */
export function keptColumns(
  before: readonly GridColumn[] | undefined,
  next: readonly GridColumn[],
  current: readonly GridColumn[],
): GridColumn[] {
  if (before === undefined) return [...next];
  const given = new Map(before.map((column) => [keyOf(column), column]));
  const held = new Map(current.map((column) => [keyOf(column), column]));
  const columns = new Map(
    next.map((column) => {
      const key = keyOf(column);
      const was = given.get(key);
      const now = held.get(key);
      if (was === undefined || now === undefined) return [key, column];
      const kept: GridColumn = { ...column };
      // Each the drawing gave as before is the person's.
      if (was.width === column.width) {
        if (now.width === undefined) delete kept.width;
        else kept.width = now.width;
      }
      if (was.pin === column.pin) {
        if (now.pin === undefined) delete kept.pin;
        else kept.pin = now.pin;
      }
      if (was.hidden === column.hidden) {
        if (now.hidden === undefined) delete kept.hidden;
        else kept.hidden = now.hidden;
      }
      return [key, kept];
    }),
  );
  // The drawing reordered the columns it had: its order wins.
  const stayedIn = (list: readonly GridColumn[]) =>
    list.map(keyOf).filter((key) => given.has(key) && columns.has(key));
  if (JSON.stringify(stayedIn(next)) !== JSON.stringify(stayedIn(before))) {
    return [...columns.values()];
  }
  // The person's order of the columns that stayed, each that came after its neighbor in the drawing.
  const keys = current.map(keyOf).filter((key) => columns.has(key));
  let previous: string | null = null;
  for (const column of next) {
    const key = keyOf(column);
    if (!keys.includes(key))
      keys.splice(previous === null ? 0 : keys.indexOf(previous) + 1, 0, key);
    previous = key;
  }
  return keys.flatMap((key) => columns.get(key) ?? []);
}
