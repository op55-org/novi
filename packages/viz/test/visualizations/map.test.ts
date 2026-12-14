import type { BaseMap } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { drawingToSVG, drawPicture } from "../../src/index.ts";
import { map } from "../../src/visualizations/map/definition.ts";
import { account, specOf } from "../accounting.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { accountOf } from "../corpus/account.ts";
import { readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, interactiveContext, render, staticContext } from "../helpers.ts";

const baseMap: BaseMap = {
  version: 1,
  tiles: "https://{s}.tiles.example/{z}/{x}/{y}{r}",
  darkTiles: "https://night.example/{z}/{x}/{y}",
  attribution: { text: "© Example", url: "https://example.org/credit" },
  maxZoom: 19,
  tileSize: 512,
  subdomains: ["a", "b"],
  crossOrigin: null,
  referrerPolicy: "origin",
};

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
  it("draws even a world view on tiles, including the edges of the band but never losing a polar point", async () => {
    for (const latitude of [-81, -80, 80, 81]) {
      const result = places([
        [latitude, -120],
        [20, 150],
      ]);
      const { drawing } = await draw("map", result, {}, { ...interactiveContext(), baseMap });
      if (drawing.kind !== "chart") throw new Error("not a chart");
      const tiled = Math.abs(latitude) <= 80;
      expect(drawing.options.projection).toEqual({
        type: tiled ? "mercator" : "equal-earth",
        fit: "world",
      });
      expect(Boolean(drawing.options.basemap)).toBe(tiled);
      expect(drawing.settingHelp?.showBaseMap).toBe(
        tiled ? undefined : "Street maps only cover points within 80° of the equator.",
      );
      expect(drawing.options.marks.map((mark) => specOf(mark)?.id)).toEqual(
        tiled ? ["points"] : ["countries", "points"],
      );
      expect(account(drawing, result).shown).toEqual([{ mark: "points", rows: 2, left: 0 }]);
    }
  });

  it.each([
    [42.44, 18.54, 19],
    [-80, -180, 22],
    [79.998, 179.995, 19],
    [10, 179.997, 19],
  ] as const)(
    "centers %s in the Mercator plane down to street level",
    async (latitude, longitude, maxZoom) => {
      const result = places([
        [latitude, longitude],
        [latitude + 0.002, longitude + 0.005 > 180 ? longitude + 0.005 - 360 : longitude + 0.005],
        [89, 200],
      ]);
      const { drawing } = await draw(
        "map",
        result,
        {},
        { ...interactiveContext(), baseMap: { ...baseMap, maxZoom, tileSize: 256 } },
      );
      if (drawing.kind !== "chart") throw new Error("not a chart");
      const view = drawing.options.projection;
      if (typeof view !== "object" || typeof view.fit !== "object")
        throw new Error("not a regional map");
      const [[west, south], [east, north]] = view.fit;
      const y = (degrees: number) => Math.log(Math.tan(Math.PI / 4 + (degrees * Math.PI) / 360));
      expect(view.centralMeridian).toBeCloseTo(longitude + 0.0025, 10);
      expect(y(north) + y(south)).toBeCloseTo(y(latitude) + y(latitude + 0.002), 10);
      expect((east - west + 360) % 360).toBeCloseTo(360 / 2 ** (maxZoom - 7), 10);
      expect(drawing.options.basemap).toBeDefined();
      expect(drawing.settingHelp).toBeUndefined();
      expect(account(drawing, result).shown).toEqual([{ mark: "points", rows: 2, left: 1 }]);
    },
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

describe("the street map", () => {
  it.each(["light", "dark"] as const)(
    "hands Herceg the source and just the points in %s",
    async (theme) => {
      const result = fixtures.customersByCity();
      const drawn = await draw("map", result, {}, { ...interactiveContext(), theme, baseMap });
      const { drawing } = drawn;
      if (drawing.kind !== "chart") throw new Error("not a chart");
      const { version: _version, ...basemap } = baseMap;
      expect(drawing.options.basemap).toEqual(basemap);
      expect(drawing.options).toMatchObject({
        renderer: "canvas",
        interaction: { zoom: true },
        projection: { type: "mercator" },
        theme: { extends: theme },
      });
      expect(drawing.annotations).toEqual([]);
      expect(drawing.options.marks.map((mark) => specOf(mark)?.type)).toEqual(["geopoint"]);
      expect(account(drawing, result).shown).toEqual([{ mark: "points", rows: 12, left: 0 }]);
      expect(drawing.pictureNote).toMatch(/without the street map/);
      expect(JSON.stringify(drawn.settings)).not.toContain("tiles.example");
    },
  );

  it("keeps the untiled drawing when switched off and in every picture", async () => {
    const result = fixtures.customersByCity();
    const interactive = interactiveContext();
    const off = await draw("map", result, { showBaseMap: false }, { ...interactive, baseMap });
    const absent = await draw("map", result, {}, interactive);
    if (absent.drawing.kind !== "chart") throw new Error("not a chart");
    const { settingHelp, ...drawing } = absent.drawing;
    expect(settingHelp?.showBaseMap).toMatch(/administrator/);
    expect(accountOf(off)).toEqual(accountOf({ ...absent, drawing }));
    const plain = await draw("map", result);
    const picture = await draw(
      "map",
      result,
      { showBaseMap: true },
      { ...staticContext(), baseMap },
    );
    expect(accountOf(picture)).toEqual(accountOf(plain));
    const svg = render(picture.drawing, result);
    expect(readDrawing(svg)).toEqual(readDrawing(render(plain.drawing, result)));
    expect(svg).not.toContain("tiles.example");
    expect(svg).toContain("Montenegro");
  });

  it("puts countries under points for direct SVG exports and Node pictures of a tiled question", async () => {
    const result = fixtures.customersByCity();
    const settings = { showBaseMap: true };
    const context = { ...interactiveContext(), baseMap };
    const tiled = await draw("map", result, settings, context);
    const off = await draw("map", result, { showBaseMap: false }, context);
    const exported = drawingToSVG(tiled, result, staticContext());
    expect(readDrawing(exported)).toEqual(readDrawing(drawingToSVG(off, result, staticContext())));
    const picture = drawPicture(await map.load(), "map", result, settings, {
      title: "Customers",
      locale: "en-US",
      theme: "dark",
    });
    for (const svg of [exported, picture.svg]) {
      expect(svg).toContain("Montenegro");
      expect(svg).not.toContain("tiles.example");
      expect(svg).not.toContain("<image");
      expect(svg).not.toContain("© Example");
    }
    if (tiled.drawing.kind !== "chart") throw new Error("not a chart");
    expect(tiled.drawing.options.basemap).toBeDefined();
  });

  it("restores outlines with one notice on failure and none when switched off", async () => {
    const result = fixtures.customersByCity();
    const context = { ...interactiveContext(), baseMap, baseMapFailure: "load" as const };
    const { drawing, notices } = await draw("map", result, {}, context);
    if (drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawing.options.basemap).toBeUndefined();
    expect(drawing.options.marks.map((mark) => specOf(mark)?.id)).toEqual(["countries", "points"]);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toMatch(/CORS setting/);
    expect(drawing.options.description).toBe(notices[0]?.text);
    expect((await draw("map", result, { showBaseMap: false }, context)).notices).toEqual([]);
  });
});
