import type { ThemeSpec } from "herceg";
import type { DrawingColors } from "./contracts.ts";

/**
 * Themes for Herceg charts. In the page, charts take Herceg's `auto` theme
 * with its tokens bound to Novi's CSS variables (`apps/web/src/ui/tokens.css`),
 * so they follow light and dark mode as the rest of the app does. Output
 * made without a page (SVG and PDF exports in Node) takes literal colors,
 * since a CSS variable there only ever takes its fallback.
 */

/** Novi's surfaces, lines, and ink, in each mode, as `tokens.css` sets them. */
const NOVI = {
  light: {
    card: "#ffffff",
    line: "#d8dfde",
    ink: "#10262b",
    ink2: "#51666b",
    ink3: "#7f9195",
  },
  dark: {
    card: "#14232a",
    line: "#27393f",
    ink: "#e7eeee",
    ink2: "#9baeb1",
    ink3: "#6f8488",
  },
} as const;

const FONT =
  '"Atkinson Hyperlegible Next Variable", "Atkinson Hyperlegible Next", system-ui, -apple-system, "Segoe UI", sans-serif';

/**
 * Herceg's categorical palettes for its light and dark themes, slot for
 * slot the same hues (cobalt, persimmon, viridian, violet, red, sky,
 * saffron, orchid), checked by Herceg for color-vision deficiencies and
 * contrast against each surface. Herceg does not export its themes'
 * palettes, so they are repeated here; a test renders a chart in each of
 * Herceg's themes and checks these are still its colors.
 */
export const SERIES_PALETTE = {
  light: ["#3266d6", "#ec6a2c", "#109e7f", "#7651d8", "#e0464f", "#1f8fc8", "#c18300", "#c4489b"],
  dark: ["#5b8def", "#dc6f3a", "#20a181", "#9478ec", "#e0555d", "#3497cd", "#bf8a12", "#cb5da3"],
} as const;

/** The number of distinct series colors before they repeat. */
export const PALETTE_SIZE = SERIES_PALETTE.light.length;

/** How a chart is shown: following the page, or in one mode for output without a page. */
export type Appearance = "auto" | "light" | "dark";

/**
 * The theme for charts in the page: Herceg's `auto` theme on a transparent
 * background (the card's shows through), with text, lines, the tooltip, and
 * the font bound to Novi's tokens. Each variable carries its light value as
 * a fallback.
 */
export function hercegTheme(): ThemeSpec {
  const light = NOVI.light;
  return {
    extends: "auto",
    tokens: {
      background: "transparent",
      text: `var(--ink, ${light.ink})`,
      muted: `var(--ink-2, ${light.ink2})`,
      grid: `var(--line, ${light.line})`,
      axis: `var(--line, ${light.line})`,
    },
    style: {
      text: { font: `var(--font-sans, ${FONT})` },
      title: { fontSize: 16, fontWeight: 650 },
      tooltip: { fill: `var(--stone-1, ${light.card})`, stroke: `var(--line, ${light.line})` },
      crosshair: { stroke: `var(--ink-3, ${light.ink3})` },
    },
  };
}

/**
 * The theme for output without a page (SVG and PDF in Node): Herceg's
 * light or dark theme, painted on Novi's card surface with Novi's ink and
 * lines as literal colors. Series keep Herceg's palette for the mode.
 */
export function staticTheme(mode: "light" | "dark"): ThemeSpec {
  const colors = NOVI[mode];
  return {
    extends: mode,
    tokens: {
      background: colors.card,
      text: colors.ink,
      muted: colors.ink2,
      grid: colors.line,
      axis: colors.line,
    },
    style: {
      text: { font: FONT },
      title: { fontSize: 16, fontWeight: 650 },
      tooltip: { fill: colors.card, stroke: colors.line },
      crosshair: { stroke: colors.ink3 },
    },
  };
}

/** The theme for an appearance: the page's for `auto`, else the static one. */
export function themeFor(appearance: Appearance): ThemeSpec {
  return appearance === "auto" ? hercegTheme() : staticTheme(appearance);
}

/** Novi's ink and surface colors for an appearance, for marks that need a color of the chrome. */
export function chromeColors(appearance: Appearance): {
  ink: string;
  muted: string;
  faint: string;
  line: string;
  card: string;
} {
  if (appearance === "auto") {
    const light = NOVI.light;
    return {
      ink: `var(--ink, ${light.ink})`,
      muted: `var(--ink-2, ${light.ink2})`,
      faint: `var(--ink-3, ${light.ink3})`,
      line: `var(--line, ${light.line})`,
      card: `var(--stone-1, ${light.card})`,
    };
  }
  const colors = NOVI[appearance];
  return {
    ink: colors.ink,
    muted: colors.ink2,
    faint: colors.ink3,
    line: colors.line,
    card: colors.card,
  };
}

/**
 * Palette slot `index` as a color for an appearance: in the page, a
 * `light-dark()` pair that follows the page's color scheme as Herceg's own
 * palettes do; without one, the mode's color.
 */
export function paletteColor(index: number, appearance: Appearance): string {
  const slot = ((index % PALETTE_SIZE) + PALETTE_SIZE) % PALETTE_SIZE;
  const light = SERIES_PALETTE.light[slot] ?? SERIES_PALETTE.light[0];
  const dark = SERIES_PALETTE.dark[slot] ?? SERIES_PALETTE.dark[0];
  if (appearance === "light") return light;
  if (appearance === "dark") return dark;
  return `light-dark(${light}, ${dark})`;
}

/**
 * The colors and font a self-drawn visualization paints with
 * (`ElementInput.colors`): in the page, Novi's variables, which follow
 * light and dark mode; for output without a page, one mode's colors.
 */
export function drawingColors(appearance: Appearance): DrawingColors {
  const chrome = chromeColors(appearance);
  return {
    text: chrome.ink,
    muted: chrome.muted,
    faint: chrome.faint,
    line: chrome.line,
    background: appearance === "auto" ? "transparent" : chrome.card,
    accent: paletteColor(0, appearance),
    series: Array.from({ length: PALETTE_SIZE }, (_, index) => paletteColor(index, appearance)),
    font: appearance === "auto" ? `var(--font-sans, ${FONT})` : FONT,
  };
}
