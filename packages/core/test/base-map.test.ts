import { describe, expect, it } from "vitest";
import { baseMapSchema, tileOrigins } from "../src/index.ts";

const map = {
  version: 1,
  tiles: "https://tiles.example/{z}/{x}/{y}.png",
  attribution: { text: "© Example", url: "https://example.org/#licence" },
};

describe("a base map", () => {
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
