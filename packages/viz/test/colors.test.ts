import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import { inkOver } from "../src/colors.ts";
import * as fixtures from "../src/fixtures.ts";
import { type ChartDrawing, SERIES_PALETTE, type StoredSettings } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { draw, staticContext } from "./helpers.ts";

/**
 * Colors as a person relies on them, read from what is drawn (legend
 * swatches beside their names, each bar's fill beside the item Herceg
 * lists there), never from the drawing's own scale: one series is one
 * color in every chart of a dashboard that shows the same series, and at
 * every size, two series are two colors, and a color a person stored is
 * the color drawn.
 */

/**
 * The colors of the series present, by the suite's own account of the
 * documented rule (docs/architecture.md, "Series colors are assigned by
 * value"): each value's FNV-1a hash picks a palette color; values that
 * land on a taken one, in the order of their names, take the next free.
 * The palette is the theme's, its definition.
 */
function expectedColors(values: readonly string[]): Map<string, string> {
  const palette = SERIES_PALETTE.light;
  const taken = new Set<number>();
  const out = new Map<string, string>();
  for (const value of [...new Set(values)].sort()) {
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 0x01000193);
    let slot = (h >>> 0) % palette.length;
    while (taken.size < palette.length && taken.has(slot)) slot = (slot + 1) % palette.length;
    taken.add(slot);
    out.set(value, (palette[slot] ?? "").toLowerCase());
  }
  return out;
}

const SIZES = [
  [240, 160],
  [640, 360],
  [1200, 800],
] as const;

/** The colors a drawing draws each series value in: its legend's, and its bars'. */
async function colorsDrawn(
  type: string,
  result: ReturnType<typeof fixtures.makeResult>,
  settings: StoredSettings,
  [width, height]: readonly [number, number],
): Promise<Map<string, Set<string>>> {
  const drawing = (await draw(type, result, settings, { ...staticContext(), width, height }))
    .drawing as ChartDrawing;
  const { output, items } = renderToSVG({ ...drawing.options, width, height }, { report: "items" });
  const read = readDrawing(output);
  const colors = new Map<string, Set<string>>();
  const add = (name: string, fill: string) =>
    colors.set(name, (colors.get(name) ?? new Set()).add(fill.toLowerCase()));
  for (const entry of read.legend) add(entry.text, entry.fill);
  // A bar's or a slice's fill, where Herceg lists the item of a series or a part standing there.
  for (const item of items) {
    if (item.box === undefined) continue;
    // Herceg keys a series by its mark and its value; a part is its grouping's value.
    const info = item.markId === undefined ? undefined : drawing.marks[item.markId];
    const grouping = info?.dimensions[0];
    const row = item.row ?? item.rows?.[0];
    const key = Array.isArray(item.seriesKey)
      ? item.seriesKey.at(-1)
      : (item.seriesKey ??
        (grouping !== undefined && row !== undefined
          ? info?.table.value(grouping, row)
          : undefined));
    if (key === undefined || key === null) continue;
    const x = item.box.x + item.box.width / 2;
    const y = item.box.y + item.box.height / 2;
    const box = read.boxes.find(
      (one) =>
        one.opacity >= 0.5 &&
        x >= one.x0 - 0.5 &&
        x <= one.x1 + 0.5 &&
        y >= one.y0 - 0.5 &&
        y <= one.y1 + 0.5,
    );
    const sector = read.sectors.find((one) => {
      // Degrees clockwise from the top, as the reader gives a sector's.
      const turn = ((Math.atan2(x - one.cx, one.cy - y) * 180) / Math.PI + 360) % 360;
      return Math.hypot(x - one.cx, y - one.cy) <= one.r && turn >= one.from && turn <= one.to;
    });
    const fill = box?.fill ?? sector?.fill;
    if (fill !== undefined) add(String(key), fill);
  }
  return colors;
}

const CATEGORY = { name: "category", displayName: "Category", baseType: "string" } as const;
const REVENUE = {
  name: "revenue",
  displayName: "Revenue",
  baseType: "float",
  kind: "aggregation",
  additive: true,
} as const;
const NAMES = ["Kitchen", "Outdoor", "Books"];

/** Revenue by month and category: three months of three categories, few enough to list at every size. */
const byMonth = () =>
  fixtures.makeResult(
    [
      { name: "month", displayName: "Month", baseType: "datetime", unit: "month" },
      CATEGORY,
      REVENUE,
    ],
    [0, 1, 2].flatMap((month) =>
      NAMES.map((name, index) => [Date.UTC(2026, month, 1), name, 10 + month * 3 + index]),
    ),
  );

/** Revenue by category: the same three, or some of them (a card filtered to fewer). */
const byCategory = (names: readonly string[] = NAMES) =>
  fixtures.makeResult(
    [CATEGORY, REVENUE],
    names.map((name, index) => [name, 30 + index * 7]),
  );

describe("colors as drawn", () => {
  it("one category is one color in every chart of a dashboard, at every size, and two are two", async () => {
    const charts: [string, ReturnType<typeof fixtures.makeResult>][] = [
      ["bar", byMonth()],
      ["line", byMonth()],
      ["area", byMonth()],
      ["pie", byCategory()],
      ["treemap", byCategory()],
    ];
    const everywhere = new Map<string, Set<string>>();
    for (const [type, result] of charts) {
      for (const size of SIZES) {
        const drawn = await colorsDrawn(type, result, {}, size);
        // Within one drawing: one color a category, and no two categories alike.
        const own = [...drawn].filter(([name]) => NAMES.includes(name));
        for (const [name, fills] of own) {
          expect([type, size, name, fills.size]).toEqual([type, size, name, 1]);
        }
        const firsts = own.map(([, fills]) => [...fills][0]);
        expect([type, size, new Set(firsts).size]).toEqual([type, size, firsts.length]);
        for (const [name, fills] of own) {
          for (const fill of fills)
            everywhere.set(name, (everywhere.get(name) ?? new Set()).add(fill));
        }
      }
    }
    expect([...everywhere.keys()].sort()).toEqual([...NAMES].sort());
    // Each the color its value takes among the three, by the suite's account.
    const expected = expectedColors(NAMES);
    for (const [name, fills] of everywhere)
      expect([name, [...fills]]).toEqual([name, [expected.get(name)]]);
    for (const [name, fills] of everywhere)
      expect([name, [...fills]]).toEqual([name, [...fills].slice(0, 1)]);
  });

  it("a card of fewer categories draws two in two colors", async () => {
    // Where a category had stepped aside for one this card leaves out, it
    // takes its own color here (docs/architecture.md, "Series colors are
    // assigned by value"): only the cards of the same categories agree.
    for (const size of SIZES) {
      const drawn = await colorsDrawn("pie", byCategory(["Outdoor", "Books"]), {}, size);
      const fills = ["Outdoor", "Books"].map((name) => [...(drawn.get(name) ?? [])]);
      for (const own of fills) expect([size, own.length]).toEqual([size, 1]);
      expect([size, new Set(fills.flat()).size]).toEqual([size, 2]);
      const expected = expectedColors(["Outdoor", "Books"]);
      expect([size, fills.flat()]).toEqual([
        size,
        ["Outdoor", "Books"].map((name) => expected.get(name)),
      ]);
    }
  });

  it("a color a person stored is the color drawn, in the legend and on every bar, at every size", async () => {
    const result = byMonth();
    const stored = { seriesSettings: { Kitchen: { color: "#7a3fb2" } } };
    for (const size of SIZES) {
      const drawn = await colorsDrawn("bar", result, stored, size);
      expect([size, [...(drawn.get("Kitchen") ?? [])]]).toEqual([size, ["#7a3fb2"]]);
      expect([size, drawn.get("Outdoor")?.has("#7a3fb2")]).toEqual([size, false]);
    }
  });
});

describe("the ink of a name written over a color", () => {
  /** WCAG's contrast of two hex colors. */
  const contrast = (one: string, other: string) => {
    const luminance = (color: string) =>
      [0.2126, 0.7152, 0.0722].reduce((sum, weight, at) => {
        const share = Number.parseInt(color.slice(1 + at * 2, 3 + at * 2), 16) / 255;
        return sum + weight * (share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4);
      }, 0);
    const [dark = 0, light = 0] = [luminance(one), luminance(other)].sort((a, b) => a - b);
    return (light + 0.05) / (dark + 0.05);
  };

  it("reads at 3:1 or better on every palette color, in light and in dark", () => {
    for (const mode of ["light", "dark"] as const) {
      for (const color of SERIES_PALETTE[mode]) {
        const ink = inkOver(() => color, mode);
        expect(ink, color).toMatch(/^#(?:ffffff|000000)$/);
        expect(contrast(color, ink), color).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("follows the page's mode where the two modes' colors take two inks, and reads short hex colors", () => {
    const colors = { light: "#000", dark: "#fff" };
    expect(inkOver((mode) => colors[mode], "auto")).toBe("light-dark(#ffffff, #000000)");
    expect(inkOver(() => "#123", "auto")).toBe("#ffffff");
  });
});
