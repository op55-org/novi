import { bar, renderToSVG, table } from "herceg";
import { describe, expect, it } from "vitest";
import { random, revenueByCategory } from "../src/fixtures.ts";
import {
  chosenColor,
  colorScale,
  PALETTE_SIZE,
  paletteColor,
  SERIES_PALETTE,
  seriesColors,
  seriesSlots,
} from "../src/index.ts";
import { draw, interactiveContext } from "./helpers.ts";

const NAMES = [
  "Kitchen",
  "Outdoor",
  "Books",
  "Toys",
  "Garden",
  "Delivered",
  "Shipped",
  "Paid",
  "Pending",
  "Cancelled",
  "Refunded",
  "Search",
  "Social",
  "Email",
  "Direct",
  "North",
  "South",
];

/** Some of `values`, chosen by `next`. */
function someOf(values: readonly string[], next: () => number, most: number): string[] {
  const shuffled = [...values].sort(() => next() - 0.5);
  return shuffled.slice(0, 1 + Math.floor(next() * most));
}

describe("series colors", () => {
  it("are a function of the values present, not of their order", () => {
    const a = seriesColors(["Kitchen", "Books", "Toys"], "light");
    const b = seriesColors(["Toys", "Kitchen", "Books"], "light");
    expect(a).toEqual(b);
  });

  it("differ for every series present, up to the palette's size", () => {
    const next = random(3);
    for (let trial = 0; trial < 200; trial++) {
      const present = someOf(NAMES, next, PALETTE_SIZE);
      const slots = seriesSlots(present);
      expect(new Set(slots.values()).size).toBe(present.length);
    }
  });

  it("stay the same for the series left when others are removed", () => {
    // A series keeps its color whatever else is filtered out, unless it
    // had stepped aside for another that took its slot first.
    const next = random(9);
    for (let trial = 0; trial < 300; trial++) {
      const all = someOf(NAMES, next, PALETTE_SIZE);
      const full = seriesSlots(all);
      const left = all.filter(() => next() < 0.6);
      const after = seriesSlots(left);
      for (const name of left) {
        const alone = seriesSlots([name]).get(name);
        if (full.get(name) === alone) expect(after.get(name), name).toBe(alone);
      }
    }
  });

  it("keep the colors of the shop's categories when a filter removes any one of them", () => {
    const categories = ["Kitchen", "Books", "Garden"];
    const all = seriesColors(categories, "light");
    for (const removed of categories) {
      const left = categories.filter((name) => name !== removed);
      const after = seriesColors(left, "light");
      for (const name of left) expect(after[name], name).toBe(all[name]);
    }
  });

  it("follow a person's choice over the palette", () => {
    const colors = seriesColors(["Kitchen", "Books"], "dark", { Books: "#ff0000" });
    expect(colors.Books).toBe("#ff0000");
    expect(Object.values(SERIES_PALETTE.dark)).toContain(colors.Kitchen);
  });

  it("keep a chosen palette color's hue in light and dark", () => {
    const cobalt = SERIES_PALETTE.light[0] ?? "";
    const choice = { Books: cobalt };
    expect(seriesColors(["Books"], "dark", choice).Books).toBe(SERIES_PALETTE.dark[0]);
    expect(seriesColors(["Books"], "light", choice).Books).toBe(cobalt);
    expect(seriesColors(["Books"], "auto", choice).Books).toBe(paletteColor(0, "auto"));
    // Chosen in the dark shade, or in capitals, it is the same color.
    expect(chosenColor((SERIES_PALETTE.dark[3] ?? "").toUpperCase(), "light")).toBe(
      SERIES_PALETTE.light[3],
    );
  });

  it("draw a single series in its chosen color, in the page's shade of it", async () => {
    const result = revenueByCategory();
    const drawn = await draw(
      "bar",
      result,
      { seriesSettings: { sum_total: { color: SERIES_PALETTE.light[2] ?? "" } } },
      interactiveContext(),
    );
    expect(drawn.drawing.kind === "chart" && drawn.drawing.series[0]?.color).toBe(
      paletteColor(2, "auto"),
    );
  });

  it("follow the page's light or dark colors in the web app", () => {
    const slot = seriesSlots(["Books"]).get("Books") ?? 0;
    expect(seriesColors(["Books"], "auto").Books).toBe(
      `light-dark(${SERIES_PALETTE.light[slot]}, ${SERIES_PALETTE.dark[slot]})`,
    );
    expect(paletteColor(slot, "light")).toBe(SERIES_PALETTE.light[slot]);
  });

  it("make a scale with the drawn order as its domain", () => {
    const scale = colorScale(["Toys", "Books", "Toys"], "light");
    expect(scale.domain).toEqual(["Toys", "Books"]);
    expect(Object.keys(scale.map).sort()).toEqual(["Books", "Toys"]);
  });
});

describe("the palette", () => {
  it.each(["light", "dark"] as const)("is Herceg's own %s palette, in its order", (theme) => {
    const names = Array.from({ length: PALETTE_SIZE }, (_, index) => `series ${index}`);
    const svg = renderToSVG({
      width: 400,
      height: 200,
      theme,
      animation: false,
      marks: [
        bar(table({ name: names, value: new Float64Array(names.map(() => 1)) }), {
          x: "name",
          y: "value",
          series: "name",
        }),
      ],
    });
    const drawn = [...svg.matchAll(/fill="(#[0-9a-fA-F]{6})"/g)].map((match) =>
      (match[1] ?? "").toLowerCase(),
    );
    const order = SERIES_PALETTE[theme].filter((color) => drawn.includes(color));
    expect(order).toEqual(SERIES_PALETTE[theme]);
    // Herceg draws them in palette order, first series first.
    const firsts = SERIES_PALETTE[theme].map((color) => drawn.indexOf(color));
    expect([...firsts].sort((a, b) => a - b)).toEqual(firsts);
  });
});
