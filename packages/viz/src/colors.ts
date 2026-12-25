import { pairKey } from "./pairs.ts";
import { ownValue, recordByName } from "./records.ts";
import { EMPTY } from "./table.ts";
import {
  type Appearance,
  chromeColors,
  PALETTE_SIZE,
  paletteColor,
  SERIES_PALETTE,
} from "./theme.ts";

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
 *
 * The empty group (`EMPTY`: rows whose grouping has no value) takes no
 * slot: it is drawn in a neutral color of the chrome, never a palette
 * color, so it reads as no value rather than as one more.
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

/** The palette slot each value takes among `values` (see above); the empty group takes none. */
export function seriesSlots(values: readonly string[]): Map<string, number> {
  const unique = [...new Set(values)].filter((value) => value !== EMPTY).sort();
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

/** The empty group's color in an appearance: a neutral of the chrome, not a palette color. */
export function emptyColor(appearance: Appearance): string {
  return chromeColors(appearance).muted;
}

/**
 * Colors by value for the series present: each value's palette color in
 * the appearance (the empty group's neutral one), unless `overrides` (a
 * person's choice, by value) gives one.
 */
export function seriesColors(
  values: readonly string[],
  appearance: Appearance,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const slots = seriesSlots(values);
  const colors = recordByName<string>();
  const color = (value: string, own: string) => {
    const chosen = ownValue(overrides, value);
    colors[value] = chosen === undefined ? own : chosenColor(chosen, appearance);
  };
  for (const [value, slot] of slots) color(value, paletteColor(slot, appearance));
  if (values.includes(EMPTY)) color(EMPTY, emptyColor(appearance));
  return colors;
}

/**
 * Colors of the pairs of measures and values a chart split by a grouping
 * draws for several measures, by `pairKey`. The first measure's pairs take
 * their values' colors (`seriesColors`), as a split of that measure alone
 * draws them, so its series look as they did and as "North" does on every
 * chart; every other pair takes the palette slot its key hashes to, or the
 * next free one while any is free. Past the palette, colors repeat. The
 * empty group's pairs take neutral colors of the chrome, the first
 * measure's the empty group's own. `overrides`, by pair key, win.
 */
export function pairColors(
  measures: readonly string[],
  values: readonly string[],
  appearance: Appearance,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const [first, ...others] = measures;
  const named = values.filter((value) => value !== EMPTY);
  const slots = seriesSlots(named);
  const taken = new Set(slots.values());
  const colors = recordByName<string>();
  const put = (key: string, own: string) => {
    const chosen = ownValue(overrides, key);
    colors[key] = chosen === undefined ? own : chosenColor(chosen, appearance);
  };
  if (first !== undefined) {
    for (const value of named)
      put(pairKey(first, value), paletteColor(slots.get(value) ?? 0, appearance));
  }
  const rest = others.flatMap((measure) => named.map((value) => pairKey(measure, value))).sort();
  for (const key of rest) {
    let slot = hash(key) % PALETTE_SIZE;
    if (taken.size < PALETTE_SIZE) {
      while (taken.has(slot)) slot = (slot + 1) % PALETTE_SIZE;
    }
    taken.add(slot);
    put(key, paletteColor(slot, appearance));
  }
  if (values.includes(EMPTY)) {
    const chrome = chromeColors(appearance);
    measures.forEach((measure, index) => {
      put(pairKey(measure, EMPTY), index === 0 ? chrome.muted : chrome.faint);
    });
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

/**
 * The ink a name is written in over a color, as Herceg writes inside its
 * bars: white wherever it reaches 3:1 against the color, else black.
 * `colorIn` is the color in each mode, a hex color.
 */
export function inkOver(
  colorIn: (mode: "light" | "dark") => string,
  appearance: Appearance,
): string {
  const ink = (mode: "light" | "dark") =>
    1.05 / (luminance(colorIn(mode)) + 0.05) >= 3 ? "#ffffff" : "#000000";
  if (appearance !== "auto") return ink(appearance);
  const [light, dark] = [ink("light"), ink("dark")];
  return light === dark ? light : `light-dark(${light}, ${dark})`;
}

/** A hex color's relative luminance, as WCAG defines it. */
function luminance(color: string): number {
  const digits = color.slice(1);
  const wide = digits.length === 3 ? digits.replace(/./g, "$&$&") : digits;
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map((at) => {
    const share = Number.parseInt(wide.slice(at, at + 2), 16) / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** A CSS color a person may give: a hex color. Anything else is not taken. */
export const isColor = (value: unknown): value is string =>
  typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value);
