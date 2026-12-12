import { expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { noticeTexts } from "../src/index.ts";
import { draw, render } from "./helpers.ts";

const group: ColumnSpec = { name: "name", baseType: "string" };
const other: ColumnSpec = { name: "other", baseType: "string" };
const amount: ColumnSpec = {
  name: "amount",
  baseType: "integer",
  encoding: "string",
  kind: "aggregation",
  additive: true,
};
const big = 2n ** 53n;
const rows = [
  ["A", big + 1n],
  ["A", big + 1n],
  ["B", 2n * big + 1n],
] as const;
const total = (name: string) =>
  rows.filter(([label]) => label === name).reduce((sum, [, value]) => sum + value, 0n);
const written = (n: bigint) => n.toLocaleString("en-US");
function titles(svg: string) {
  return [...svg.matchAll(/<title[^>]*>([^<]*)<\/title>/g)].map((match) => match[1] ?? "");
}

for (const type of ["pie", "treemap", "funnel", "sunburst", "sankey", "radar", "heatmap"]) {
  it(`${type} distinguishes a group's exact sum from its neighbor's own value`, async () => {
    const levels = ["sunburst", "sankey", "heatmap"].includes(type);
    const result = makeResult(
      [group, ...(levels ? [other] : []), amount],
      [
        ...rows.map(([name, n], i) => [
          name,
          ...(levels ? [type === "heatmap" ? "x" : (["x", "y", "z"][i] ?? "")] : []),
          String(n),
        ]),
        ...(type === "radar" ? [["C", "1"]] : []),
      ],
    );
    const { drawing, notices } = await draw(type, result);
    const messages = noticeTexts(notices).join(" ");
    const readings = titles(render(drawing, result));
    const approximate = messages.includes("approximate");
    for (const label of ["A", "B"]) {
      const text = written(total(label));
      const here = readings.filter(
        (title) =>
          title.startsWith(label + "\n") ||
          title.includes(label + ":") ||
          title.includes(label + " ·") ||
          title.includes(label + " (") ||
          title.includes("\n" + label + "\n"),
      );
      if (type === "sunburst" || type === "sankey") {
        expect(messages).toContain(label + " " + text);
        expect(approximate).toBe(true);
        expect(here.join(" ")).toContain("≈");
      } else {
        expect(here.join(" ")).toContain(text);
        expect(here.join(" ")).not.toContain(written(total(label === "A" ? "B" : "A")));
      }
    }
    if (type === "funnel")
      expect(readings.join(" ").replace(/&#62;|&gt;/g, ">")).toContain(
        ">99.999% of the first stage",
      );
    if (type === "pie" || type === "treemap") {
      const percent = Number(
        (total("A") * 100n + (total("A") + total("B")) / 2n) / (total("A") + total("B")),
      );
      expect(readings.join(" ")).toContain(`${percent}%`);
    }
  });
}

it("writes every waterfall balance from signed amounts", async () => {
  const values = [big + 1n, big + 1n, -2n * big];
  const result = makeResult(
    [group, amount],
    values.map((v, i) => [String(i), String(v)]),
  );
  const { drawing } = await draw("waterfall", result, { labels: "both" });
  const readings = titles(render(drawing, result));
  let running = 0n;
  for (const [i, value] of values.entries()) {
    running += value;
    expect(readings[i]).toContain("total " + written(running));
  }
  expect(readings.at(-1)).toContain("total " + written(running));
});

it("ranks categories and chooses Other by exact totals when both round to one double", async () => {
  const result = makeResult(
    [group, amount],
    [
      ["B", String(total("B"))],
      ["A", String(rows[0][1])],
      ["A", String(rows[1][1])],
      ["C", "1"],
      ["D", "2"],
    ],
  );
  const { drawing } = await draw("pie", result, { maxSlices: 2, minShare: 0 });
  if (drawing.kind !== "chart") throw new Error("no chart");
  expect(drawing.series.map((entry) => entry.label)).toEqual(["A", "Other"]);
  expect(titles(render(drawing, result)).join(" ")).toContain(written(total("B") + 3n));
  const split = makeResult(
    [group, other, amount],
    ["B", "A", "A", "C", "D"].map((name, i) => [
      name,
      String(i),
      [String(total("B")), String(big + 1n), String(big + 1n), "1", "2"][i] ?? "",
    ]),
  );
  const bar = await draw("bar", split, {
    x: "name",
    series: "other",
    sort: "descending",
    stack: "stacked",
  });
  if (bar.drawing.kind !== "chart") throw new Error("no bar");
  expect(bar.drawing.options.x).toMatchObject({ domain: ["A", "B", "D", "C"] });
});

for (const type of ["bar", "row", "area"]) {
  it(`${type} names the rounding in a normalized stack and writes the original amounts`, async () => {
    const values = [big + 1n, big + 1n, total("B"), 2n];
    const result = makeResult(
      [group, other, amount],
      values.map((value, i) => [i < 2 ? "A" : "B", i % 2 ? "Y" : "X", String(value)]),
    );
    const { drawing, notices } = await draw(type, result, {
      x: "name",
      series: "other",
      stack: "normalized",
    });
    const readings = titles(render(drawing, result));
    for (const value of values) expect(readings.join(" ")).toContain(written(value) + " raw");
    const part = values[0] ?? 0n;
    const share = (part * 100n) / (part + (values[1] ?? 0n));
    expect(readings.join(" ")).toContain(`${share}% share`);
    expect(noticeTexts(notices).join(" ")).toMatch(/shares.*approximate/i);
  });
}

for (const type of ["pie", "treemap", "funnel"]) {
  it(`${type} gives a nonzero share too small to show as a bound`, async () => {
    const result = makeResult(
      [group, amount],
      [
        ["A", String(2n ** 56n)],
        ["B", "1"],
      ],
    );
    const { drawing } = await draw(type, result);
    const readings = titles(render(drawing, result))
      .join(" ")
      .replace(/&#60;|&lt;/g, "<")
      .replace(/&#62;|&gt;/g, ">");
    // The tiny second part occupies less than a pixel in a slice or a tree.
    // The funnel still has a full horizontal band for that stage.
    expect(readings).toContain(type === "funnel" ? "<0.001%" : ">99.999%");
  });
}
