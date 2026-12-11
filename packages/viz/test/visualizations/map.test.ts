import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { map } from "../../src/visualizations/map/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, render } from "../helpers.ts";

describeVisualization(map, {
  fits: fixtures.customersByCity,
  misfits: { result: fixtures.revenueByCategory, reason: /latitude and a longitude/ },
  stored: { size: "sum_total", name: "city" },
  resolvesTo: { latitude: "latitude", longitude: "longitude", size: "sum_total", name: "city" },
  gone: { latitude: GONE },
});

describe("map coordinates", () => {
  it("places points by any number chosen, leaving out and counting values no place has", async () => {
    // Customers as the latitude: 5 cities have fewer than 90, the other 7 no place.
    const drawn = await draw("map", fixtures.customersByCity(), { latitude: "count" });
    expect(drawn.settings).toMatchObject({ latitude: "count", longitude: "longitude" });
    expect(drawn.issues).toEqual([]);
    expect(drawn.drawing.issues).toEqual([
      expect.objectContaining({ rows: 7, column: "count", reason: "no-place" }),
    ]);
    expect(drawn.notices.map((notice) => notice.text)).toEqual([
      "7 rows have a Customers that no place has and are not shown.",
    ]);
  });
});

describe("places at the edges of the world", () => {
  const CITY = { name: "city", displayName: "City", baseType: "string" } as const;
  const LATITUDE = {
    name: "latitude",
    displayName: "Latitude",
    baseType: "float",
    semanticType: "latitude",
  } as const;
  const LONGITUDE = {
    name: "longitude",
    displayName: "Longitude",
    baseType: "float",
    semanticType: "longitude",
  } as const;
  const AMOUNT = {
    name: "amount",
    displayName: "Amount",
    baseType: "float",
    kind: "aggregation",
    additive: true,
  } as const;
  const places = (rows: readonly (readonly [number, number])[]) =>
    fixtures.makeResult(
      [CITY, LATITUDE, LONGITUDE, AMOUNT],
      rows.map(([lat, lon], index) => [`Place ${index}`, lat, lon, index + 1]),
    );
  const cases: Record<string, readonly (readonly [number, number])[]> = {
    "the equator": [[0, 0]],
    ...Object.fromEntries(
      [84, -84, 85, -85, 89, -89, 90, -90].map((lat) => [`latitude ${lat} alone`, [[lat, 0]]]),
    ),
    "every edge at once": [
      [0, 0],
      [84, 10],
      [-85, 20],
      [89, 30],
      [-90, 40],
    ],
    "the date line": [[10, 180]],
    "either side of the date line": [
      [10, 179.5],
      [10, -179.5],
    ],
    "all in one spot": [
      [51.5, -0.1],
      [51.5, -0.1],
      [51.5, -0.1],
    ],
  };
  for (const [name, rows] of Object.entries(cases)) {
    it(`draws every place of ${name}, in view`, async () => {
      const result = places(rows);
      const implementation = await map.load();
      expect(faultsOf(implementation, "map", result, {})).toEqual([]);
      const drawn = await draw("map", result);
      expect(drawn.notices).toEqual([]);
      if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
      const svg = render(drawn.drawing, result);
      expect(readDrawing(svg).description).toContain(
        `${rows.length} ${rows.length === 1 ? "point" : "points"} on the map`,
      );
    });
  }
});
