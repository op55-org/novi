import { expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { drawVisualization, upgradeSettings } from "../src/index.ts";
import { registry, render, staticContext } from "./helpers.ts";

const marker = "\ue000";
const keys = [
  marker + "foo",
  marker.repeat(2) + "foo",
  marker.repeat(3) + "foo",
  marker + "(empty)",
  "",
];
const saved = Object.fromEntries(
  keys.map((key, i) => [
    key,
    {
      title: `Saved ${i + 1}`,
      color: ["#ff0000", "#00ff00", "#0000ff", "#112233", "#334455"][i] ?? "#334455",
    },
  ]),
);
const group: ColumnSpec = { name: "group", baseType: "string" };
const amount: ColumnSpec = {
  name: "amount",
  baseType: "float",
  kind: "aggregation",
  additive: true,
};
const labels = [...keys, null];
const mappings = keys.map((value, i) => ({ value, text: `Mapped ${i + 1}` }));
for (const type of ["bar", "table", "pivot"]) {
  it(`draws the authored mapping of each raw ${type} category`, async () => {
    const result = makeResult(
      [
        { ...group, display: { mappings } },
        ...(type === "pivot" ? [{ name: "across", baseType: "string" } as const] : []),
        amount,
      ],
      labels.map((label, i) => [label, ...(type === "pivot" ? ["A"] : []), i + 1]),
    );
    const { drawing } = await drawVisualization(
      registry,
      result,
      { type, settings: {} },
      staticContext(),
    );
    const written = render(drawing, result);
    for (const { text } of mappings) expect(written).toContain(text);
  });
}
for (const type of [
  "area",
  "bar",
  "row",
  "line",
  "pie",
  "treemap",
  "sunburst",
  "funnel",
  "sankey",
  "radar",
  "map",
  "scatter",
]) {
  it(`saves a raw name beside a missing one on ${type}`, async () => {
    const point = type === "map" || type === "scatter";
    const split = ["area", "bar", "row", "line", "radar"].includes(type);
    const levels = ["sunburst", "sankey"].includes(type);
    const result = makeResult(
      [
        group,
        ...(point
          ? ([
              { name: "latitude", baseType: "float" },
              { name: "longitude", baseType: "float" },
            ] as const)
          : split || levels
            ? ([{ name: "place", baseType: "string" }] as const)
            : []),
        amount,
      ],
      labels.flatMap((label, i) =>
        (type === "radar" ? ["Speed", "Power", "Range"] : ["A"]).map((place) => [
          label,
          ...(point ? [i + 1, i + 2] : split || levels ? [place] : []),
          i + 1,
        ]),
      ),
    );
    const settings = {
      ...(point
        ? { color: "group", ...(type === "scatter" ? { x: "latitude", y: "longitude" } : {}) }
        : split
          ? { series: "group", ...(type === "radar" ? { spokes: "place" } : { x: "place" }) }
          : {}),
      seriesSettings: saved,
    };
    const impl = await registry.load(type);
    const { drawing } = await drawVisualization(
      registry,
      result,
      { type, settings, version: 2 },
      staticContext(),
    );
    if (drawing.kind !== "chart") throw new Error("no chart");
    for (const [key, own] of Object.entries(saved)) {
      const series = drawing.series.find((entry) => entry.label === own.title);
      expect(series?.color).toBe(own.color);
      expect(series?.settingKey ?? series?.key).toBe(key);
    }
    expect(drawing.series.some((entry) => entry.label === "(empty)")).toBe(true);
    const stored = {
      seriesSettings: Object.fromEntries(
        Object.entries(saved).map(([key, v]) => [key.startsWith(marker) ? marker + key : key, v]),
      ),
    };
    expect(upgradeSettings(impl, stored, 1)).toEqual({ seriesSettings: saved });
  });
}

it("upgrades the value of a pair without changing its measure or an already raw dictionary", async () => {
  const bar = await registry.load("bar");
  const pair = (value: string) => JSON.stringify([marker + "amount", value]);
  const title = { title: "Coast" };
  expect(
    upgradeSettings(bar, { seriesSettings: { [pair(marker.repeat(3) + "west")]: title } }, 1),
  ).toEqual({ seriesSettings: { [pair(marker.repeat(2) + "west")]: title } });
  expect(upgradeSettings(bar, { seriesSettings: saved }, 1)).toEqual({ seriesSettings: saved });
});
