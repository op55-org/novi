import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import { WORLD } from "../../src/charts/world.ts";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  chartToSVG,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
  type VizContext,
} from "../../src/index.ts";
import { allCountries, countryOf } from "../../src/maps/countries.ts";
import { countries } from "../../src/visualizations/countries/definition.ts";
import { revenueByCountry } from "../../src/visualizations/countries/example.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw, itemClick, registry, render, staticContext } from "../helpers.ts";

describeVisualization(countries, {
  fits: revenueByCountry,
  misfits: { result: fixtures.revenueByCategory, reason: /grouping by country/ },
  stored: { country: "ship_country", color: "sum_total", colorScale: "log" },
  resolvesTo: { country: "ship_country", color: "sum_total", colorScale: "log" },
  gone: { country: GONE },
});

const COUNTRY = { name: "country", displayName: "Country", baseType: "string" } as const;
const ORDERS = {
  name: "orders",
  displayName: "Orders",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;
const AVERAGE = {
  name: "average",
  displayName: "Average",
  baseType: "float",
  kind: "aggregation",
  additive: false,
} as const;

const byCountry = (
  rows: readonly (readonly [string | null, number | null])[],
  measure: typeof ORDERS | typeof AVERAGE = ORDERS,
) =>
  fixtures.makeResult(
    [COUNTRY, measure],
    rows.map((row) => [...row]),
  );

/** A map of countries drawn: its drawing, what it says, and each region's tooltip. */
async function seen(
  result: ResultSet,
  settings: StoredSettings = {},
  context: Partial<VizContext> = {},
): Promise<{ drawing: ChartDrawing; notices: string[]; description: string }> {
  const drawn = await draw("countries", result, settings, { ...staticContext(), ...context });
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  const svg = render(drawn.drawing, result);
  return {
    drawing: drawn.drawing,
    notices: noticeTexts(drawn.notices),
    description: /<desc[^>]*>([^<]*)/.exec(svg)?.[1] ?? "",
  };
}

/** The part of the world a map shows: its box in degrees, or `world`. */
function viewOf(drawing: ChartDrawing): unknown {
  const { projection } = drawing.options;
  return typeof projection === "object" ? projection.fit : projection;
}

describe("the countries a text names", () => {
  it("are known by each one's codes and names, and none twice", () => {
    const names = new Set<string>();
    for (const country of allCountries()) {
      expect(names.has(country.name), country.name).toBe(false);
      names.add(country.name);
      expect(countryOf(country.name), country.name).toBe(country);
      for (const code of country.codes) {
        expect(countryOf(code), code).toBe(country);
        expect(countryOf(code.toLowerCase()), code).toBe(country);
      }
    }
    expect(names.size).toBeGreaterThan(240);
  });

  it("have each an outline of the world's or a place, and no outline is of none or of two", () => {
    const outlined = WORLD.features.map((feature) => {
      const name = String(feature.properties?.name);
      const country = countryOf(name);
      expect(country, name).toBeDefined();
      return country;
    });
    expect(new Set(outlined).size).toBe(outlined.length);
    for (const country of allCountries()) {
      expect(outlined.includes(country), country.name).toBe(country.at === undefined);
    }
  });

  it.each([
    ["Korea, Rep.", "South Korea"],
    ["KOREA, DEMOCRATIC PEOPLE'S REPUBLIC OF", "North Korea"],
    ["Congo, The Democratic Republic of the", "Democratic Republic of the Congo"],
    ["Congo", "Congo"],
    ["cote d’ivoire", "Côte d'Ivoire"],
    ["The Netherlands", "Netherlands"],
    ["St. Kitts & Nevis", "Saint Kitts and Nevis"],
    ["U.S.A.", "United States"],
    ["and", "Andorra"],
    ["Virgin Islands, British", "British Virgin Islands"],
    ["Holland", "Netherlands"],
    ["TR", "Türkiye"],
  ])("“%s” is %s", (text, name) => {
    expect(countryOf(text)?.name).toBe(name);
  });

  it.each(["Korea", "Atlantis", "England", "Europe", "", " ", "of the"])(
    "“%s” names none, or more than one",
    (text) => {
      expect(countryOf(text)).toBeUndefined();
    },
  );
});

describe("whether a map of countries fits", () => {
  const fit = (result: ResultSet) => countries.suitability(result.columns, resultStats(result));
  const named = (name: string, semanticType?: string) =>
    fixtures.makeResult(
      [{ name, baseType: "string", ...(semanticType ? { semanticType } : {}) }, ORDERS],
      [["DE", 1]],
    );

  it("is offered for a column of countries, by its meaning or its name", () => {
    expect(fit(named("land", "country"))).toMatchObject({ fits: true, score: 0.7 });
    expect(fit(named("shipCountry"))).toMatchObject({ fits: true });
    expect(fit(named("country_code"))).toMatchObject({ fits: true });
    expect(fit(named("city"))).toMatchObject({ fits: false });
    // A column an administrator says holds something else is not one, whatever its name.
    expect(fit(named("country", "category"))).toMatchObject({ fits: false });
  });

  it("is never chosen of itself", () => {
    const result = revenueByCountry();
    expect(registry.automatic(result.columns, resultStats(result))).not.toBe("countries");
  });
});

describe("a map of countries", () => {
  it("shows the part of the world its countries' main land is in, and the world where they lie apart", async () => {
    const [[west, south], [east, north]] = viewOf(
      (
        await seen(
          byCountry([
            ["France", 1],
            ["Norway", 2],
          ]),
        )
      ).drawing,
    ) as [[number, number], [number, number]];
    // Without French Guiana at 4° north, and Svalbard at 78°.
    expect(south).toBeGreaterThan(35);
    expect(north).toBeLessThan(75);
    expect(west).toBeGreaterThan(-10);
    expect(east).toBeLessThan(40);
    const apart = byCountry([
      ["Brazil", 1],
      ["Japan", 2],
    ]);
    expect(viewOf((await seen(apart)).drawing)).toBe("world");
  });

  it("shows one country among its neighbors", async () => {
    const [[west, south], [east, north]] = viewOf(
      (await seen(byCountry([["Luxembourg", 4]]))).drawing,
    ) as [[number, number], [number, number]];
    expect(east - west).toBeCloseTo(12, 5);
    expect(north - south).toBeCloseTo(7, 5);
  });

  it("adds up the rows of one country, however each writes it, and a click on it names both its names", async () => {
    const result = byCountry([
      ["United Kingdom", 8],
      ["France", 5],
      ["GB", 3],
      ["U.K.", 6],
    ]);
    const { drawing, notices, description } = await seen(result);
    expect(notices).toEqual([]);
    expect(description).toContain("from 5 (France) to 17 (United Kingdom)");
    const info = drawing.marks.regions;
    if (info === undefined) throw new Error("no regions");
    const click = (row: number) =>
      clickedValues(itemClick(info.table, { markId: "regions", row, groups: [] }), {
        result,
        drawing,
      });
    // No one name is its country's: the number is of the rows of all three.
    expect(click(0)).toEqual([
      {
        column: "orders",
        of: ["United Kingdom", "GB", "U.K."].map((value) => [{ column: "country", value }]),
      },
    ]);
    expect(click(1)).toEqual([
      { column: "country", value: "France" },
      { column: "orders", value: 5 },
    ]);
  });

  it("keeps a click on a country whose rows write it one way, summed or not", async () => {
    const result = fixtures.makeResult(
      [COUNTRY, { name: "status", displayName: "Status", baseType: "string" }, ORDERS],
      [
        ["Norway", "Paid", 4],
        ["Norway", "Open", 6],
        ["Sweden", "Paid", 5],
      ],
    );
    const { drawing } = await seen(result);
    const info = drawing.marks.regions;
    if (info === undefined) throw new Error("no regions");
    const click = itemClick(info.table, { markId: "regions", row: 0, groups: [] });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "country", value: "Norway" },
      {
        column: "orders",
        of: ["Paid", "Open"].map((value) => [
          { column: "country", value: "Norway" },
          { column: "status", value },
        ]),
        whole: true,
      },
    ]);
  });

  it("shows the last row of a country where its number does not add up, and counts the others", async () => {
    const { notices, description } = await seen(
      byCountry(
        [
          ["Spain", 1.5],
          ["Italy", 4],
          ["Spain", 2.5],
        ],
        AVERAGE,
      ),
    );
    expect(notices).toEqual(["1 row has the same Country as a later row; the later one is shown."]);
    expect(description).toContain("from 2.5 (Spain) to 4 (Italy)");
  });

  it("counts the rows of no country, and of one that is not on the map", async () => {
    const { notices } = await seen(
      byCountry([
        ["Spain", 1],
        [null, 2],
        ["Atlantis", 3],
        ["Lemuria", 4],
      ]),
    );
    expect(notices).toEqual([
      "1 row has no Country and is not shown.",
      "2 rows have a Country that is not on the map and are not shown.",
    ]);
  });

  it("draws a country too small to see as a dot over its neighbors, and as its outline where it can be seen", async () => {
    const small = byCountry([
      ["Singapore", 3],
      ["Luxembourg", 1],
      ["Germany", 9],
      ["Brazil", 9],
    ]);
    const table = async (result: ResultSet) => {
      const { drawing } = await seen(result, {}, { width: 480, height: 260 });
      const own = drawing.marks.regions?.table;
      if (own === undefined) throw new Error("no regions");
      return Array.from({ length: own.length }, (_, row) => own.value("country", row));
    };
    // In a view of the world both small ones are dots, drawn after every outline.
    expect(await table(small)).toEqual(["Germany", "Brazil", "Singapore", "Luxembourg"]);
    const near = byCountry([
      ["Luxembourg", 1],
      ["Belgium", 9],
    ]);
    expect(await table(near)).toEqual(["Luxembourg", "Belgium"]);
  });

  /** The dots of a map drawn at a size: each one's middle, by its country as its tooltip names it. */
  const dotsOf = (drawing: ChartDrawing, size: { width: number; height: number }) => {
    const svg = chartToSVG(drawing, size);
    return new Map(
      [...svg.matchAll(/ d="([^"]*)"[^>]*><title>Orders\n([^<]*): \d+<\/title>/g)].flatMap(
        ([, d = "", name = ""]) => {
          const points = [...d.matchAll(/(-?[\d.]+)[ ,](-?[\d.]+)/g)].map(([, x, y]) => [
            Number(x),
            Number(y),
          ]);
          const middle = (side: number) => {
            const own = points.map((point) => point[side] ?? 0);
            return [Math.min(...own), Math.max(...own)] as const;
          };
          const [[left, right], [top, bottom]] = [middle(0), middle(1)];
          return right - left < 8
            ? [[name, { x: (left + right) / 2, y: (top + bottom) / 2 }] as const]
            : [];
        },
      ),
    );
  };

  it("sets dots that would hide each other beside each other, each to be seen and pointed at", async () => {
    const size = { width: 320, height: 190 };
    const result = byCountry([
      ["Canada", 10],
      ["Japan", 20],
      ["Saint Martin", 3],
      ["Sint Maarten", 26],
    ]);
    const { drawing, notices } = await seen(result, {}, size);
    expect(notices).toEqual([]);
    const dots = dotsOf(drawing, size);
    const [one, other] = [dots.get("Saint Martin"), dots.get("Sint Maarten")];
    if (one === undefined || other === undefined) throw new Error("a country has no dot");
    const off = Math.hypot(one.x - other.x, one.y - other.y);
    expect(off).toBeGreaterThan(3);
    expect(off).toBeLessThan(8);
  });

  it("counts the countries its dots have no room for, and draws them all where they have", async () => {
    const every = byCountry(allCountries().map(({ name }, index) => [name, index + 1]));
    const size = { width: 320, height: 190 };
    const { drawing, notices } = await seen(every, {}, size);
    const drawn = drawing.marks.regions?.table.length ?? 0;
    expect(drawn).toBeGreaterThan(220);
    expect(drawn).toBeLessThan(every.rowCount);
    expect(notices).toEqual([`${every.rowCount - drawn} rows are not shown, for want of room.`]);
    const caribbean = byCountry(
      ["Saint Martin", "Sint Maarten", "Anguilla", "Saint Kitts and Nevis"].map((name) => [
        name,
        1,
      ]),
    );
    expect((await seen(caribbean, {}, size)).notices).toEqual([]);
  });
});
