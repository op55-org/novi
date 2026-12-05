import { type Appearance, PALETTE_SIZE, paletteColor, SERIES_PALETTE } from "./theme.ts";

/**
 * Series colors by value. A series' color is a function of what it stands
 * for (a category's value, a measure's column name), not of its place among
 * the series present: "Books" is the same color whether a filter leaves two
 * categories or ten, and on every chart of a dashboard.
 *
 * Each value hashes to a slot of Herceg's palette. Values whose slots
 * collide take the next free slot, in the order of their names, so the
 * series present always differ while there are no more than the palette's
 * eight; removing a series moves another only if that one had stepped
 * aside for it. Beyond eight, colors repeat, as Herceg's do.
 */

/** FNV-1a: a small, stable hash of text. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** The palette slot each value takes among `values` (see above). */
export function seriesSlots(values: readonly string[]): Map<string, number> {
  const unique = [...new Set(values)].sort();
  const slots = new Map<string, number>();
  const taken = new Set<number>();
  for (const value of unique) {
    let slot = hash(value) % PALETTE_SIZE;
    if (taken.size < PALETTE_SIZE) {
      while (taken.has(slot)) slot = (slot + 1) % PALETTE_SIZE;
    }
    taken.add(slot);
    slots.set(value, slot);
  }
  return slots;
}

/**
 * A color a person chose, as an appearance draws it. One of the palette's
 * colors, in either mode's shade, is that palette slot in the appearance,
 * so a series given the palette's cobalt is cobalt in light and in dark;
 * any other color is drawn as given.
 */
export function chosenColor(color: string, appearance: Appearance): string {
  const lower = color.toLowerCase();
  const light: readonly string[] = SERIES_PALETTE.light;
  const dark: readonly string[] = SERIES_PALETTE.dark;
  const slot = light.includes(lower) ? light.indexOf(lower) : dark.indexOf(lower);
  return slot >= 0 ? paletteColor(slot, appearance) : color;
}

/**
 * Colors by value for the series present: each value's palette color in
 * the appearance, unless `overrides` (a person's choice, by value) gives one.
 */
export function seriesColors(
  values: readonly string[],
  appearance: Appearance,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const slots = seriesSlots(values);
  const colors: Record<string, string> = {};
  for (const [value, slot] of slots) {
    const chosen = overrides?.[value];
    colors[value] =
      chosen === undefined ? paletteColor(slot, appearance) : chosenColor(chosen, appearance);
  }
  return colors;
}

/**
 * The color scale charts declare for their series: the values in the order
 * they are drawn (the legend's order), each mapped to its color.
 */
export function colorScale(
  values: readonly string[],
  appearance: Appearance,
  overrides?: Readonly<Record<string, string | undefined>>,
): { type: "ordinal"; domain: string[]; map: Record<string, string> } {
  const domain = [...new Set(values)];
  return { type: "ordinal", domain, map: seriesColors(domain, appearance, overrides) };
}

/** A CSS color a person may give: a hex color. Anything else is not taken. */
export const isColor = (value: unknown): value is string =>
  typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
