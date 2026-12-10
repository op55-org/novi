import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { map } from "../../src/visualizations/map/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { draw } from "../helpers.ts";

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
