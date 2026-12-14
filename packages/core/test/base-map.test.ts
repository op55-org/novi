import { describe, expect, it } from "vitest";
import { type BaseMap, baseMapSchema, tileAddressIssues, tileOrigins } from "../src/index.ts";

const map = {
  version: 1 as const,
  tiles: "https://tiles.example/{z}/{x}/{y}.png",
  attribution: { text: "© Example", url: "https://example.org/#licence" },
};

describe("a base map", () => {
  it.each([
    ["https://Maps.Example:443", "https://maps.example"],
    ["https://xn--bcher-kva.example:8443", "https://xn--bcher-kva.example:8443"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://192.0.2.1:443", "https://192.0.2.1"],
    ["http://127.0.0.1:80", "http://127.0.0.1"],
    ["https://tiles.example.", null],
    ["http://[::1]:3186", null],
    ["https://[0:0:0:0:0:0:0:1]", null],
    ["https://[2001:db8::1]", null],
    ["https://[::ffff:127.0.0.1]", null],
  ] as const)("admits only policy host sources for %s", (host, origin) => {
    for (const field of ["tiles", "darkTiles"] as const) {
      const source: BaseMap = { ...map, [field]: `${host}/{z}/{x}/{y}` };
      const parsed = baseMapSchema.safeParse(source);
      expect(parsed.success).toBe(origin !== null);
      expect(tileOrigins(source)).toEqual(
        origin === null ? [] : field === "tiles" ? [origin] : ["https://tiles.example", origin],
      );
      if (host.includes("[")) {
        expect(parsed.error?.issues).toMatchObject([
          { path: [field], message: expect.stringMatching(/host name/) },
        ]);
      }
    }
  });

  it("checks the viewer's own origin and every expanded host, whatever the port", () => {
    const sites = [new URL("https://Novi.example")];
    const source = {
      ...map,
      tiles: "https://{s}.example:9443/{z}/{x}/{y}",
      subdomains: ["other", "novi"],
    };
    expect(tileAddressIssues(source, sites)).toEqual([]);
    expect(tileAddressIssues({ ...source, crossOrigin: null }, sites)).toMatchObject([
      { field: "tiles" },
    ]);
    expect(
      tileAddressIssues({ ...source, darkTiles: "https://novi.example:443/{x}/{y}/{z}" }, sites),
    ).toMatchObject([{ field: "darkTiles" }]);
    expect(tileAddressIssues({ ...map, crossOrigin: null }, sites)).toEqual([]);
  });

  it.each([
    "tiles.example/{z}/{x}/{y}",
    "//tiles.example/{z}/{x}/{y}",
    "javascript:alert(1)/{z}/{x}/{y}",
    "data:image/png,{z}/{x}/{y}",
    "http://tiles.example/{z}/{x}/{y}",
    "https://name:password@tiles.example/{z}/{x}/{y}",
    "https://@tiles.example/{z}/{x}/{y}",
    "https://tiles.example/{z}/{y}",
    "https://tiles.example/{z}/{x}/{y}#{r}",
    "https://tiles.example/{z}/{x}/{y}/{s}",
    "https://tiles.example/{z}/{x}/{y}/{bad}",
    "https://tiles.example/{z}/{{x}}/{y}",
    "https://{x}.tiles.example/{z}/{x}/{y}",
    "https://tiles.example:70000/{z}/{x}/{y}",
    "https:///tiles.example/{z}/{x}/{y}",
    ...["'", '"', " ", ";", "\n", "\t", "\\", "*", ",", "%3b", "%2a", "%22", "%0A"].map(
      (part) => `https://${part}.tiles.example/{z}/{x}/{y}`,
    ),
  ])("refuses the address %j in either theme", (tiles) => {
    expect(baseMapSchema.safeParse({ ...map, tiles }).success).toBe(false);
    expect(baseMapSchema.safeParse({ ...map, darkTiles: tiles }).success).toBe(false);
  });

  it.each([
    { version: 2 },
    { tiles: "https://{s}.tiles.example/{z}/{x}/{y}" },
    { subdomains: ["a"] },
    { tiles: "https://{s}.tiles.example/{z}/{x}/{y}", subdomains: ["a.b"] },
    { tiles: "https://{s}.tiles.example/{z}/{x}/{y}", subdomains: ["*"] },
    { tiles: "https://{s}.tiles.example/{z}/{x}/{y}", subdomains: ["a; script-src *"] },
    { tiles: "https://api.{s}.tiles.example/{z}/{x}/{y}", subdomains: ["a"] },
    { tiles: "https://{s}.tiles.example/{z}/{x}/{y}/{s}", subdomains: ["a"] },
    { attribution: { ...map.attribution, text: "  " } },
    { attribution: { ...map.attribution, url: "javascript:alert(1)" } },
    { attribution: { ...map.attribution, url: "mailto:me@example.org" } },
    { tileSize: 32 },
    { maxZoom: -1 },
    { maxZoom: 31 },
    { maxZoom: 1.2 },
    { crossOrigin: "use-credentials" },
    { referrerPolicy: "unsafe-url" },
  ])("refuses invalid options %j", (changes) => {
    expect(baseMapSchema.safeParse({ ...map, ...changes }).success).toBe(false);
  });

  it("takes an HTTP credit, optional density and query tokens, and expands only the host", () => {
    const parsed = baseMapSchema.parse({
      ...map,
      attribution: { text: "Tiles", url: "http://example.org" },
      tiles: "https://{s}.Tiles.example:443/tile{r}?x={x}&y={y}&z={z}",
      subdomains: ["a", "b-1"],
      darkTiles: "https://a.tiles.example/dark/{z}/{x}/{y}",
      maxZoom: 0,
      tileSize: 512,
      crossOrigin: null,
      referrerPolicy: "origin",
    });
    expect(tileOrigins(parsed)).toEqual(["https://a.tiles.example", "https://b-1.tiles.example"]);
  });
});
