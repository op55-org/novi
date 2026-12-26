import { estimateText } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import { chartToSVG, type StoredSettings } from "../../src/index.ts";
import { row } from "../../src/visualizations/row/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render, staticContext } from "../helpers.ts";

describeVisualization(row, {
  fits: fixtures.revenueByProduct,
  misfits: { result: () => fixtures.revenueByMonth(), reason: /grouping of names/ },
  stored: { x: "product__category", y: ["sum_total"] },
  resolvesTo: { x: "product__category", y: ["sum_total"] },
  gone: { x: GONE },
});

describe("horizontal bars", () => {
  const CATEGORY = { name: "category", displayName: "Category", baseType: "string" } as const;
  const TOTAL = {
    name: "total",
    displayName: "Total",
    baseType: "float",
    kind: "aggregation",
    additive: true,
  } as const;
  const groups = Array.from({ length: 19 }, (_, index) => `Group ${index + 1}`);
  /** Nineteen named groups and the rows with no category, a bar each. */
  const result = () =>
    fixtures.makeResult(
      [CATEGORY, TOTAL],
      [...groups.map((name, index): [string, number] => [name, 100 - index]), [null, 50]],
    );
  /** The names of `expected` written beside the bars, drawn with `settings`. */
  const written = async (settings: StoredSettings, expected: readonly string[]) => {
    const shown = result();
    const { drawing } = await draw("row", shown, settings);
    const texts = readDrawing(render(drawing, shown)).labels.map((label) => label.text);
    return expected.filter((name) => texts.includes(name));
  };

  it("name every bar while there is room, the empty group among them", async () => {
    const expected = [...groups, "(empty)"];
    expect(await written({}, expected)).toEqual(expected);
  });

  it("name the empty group as its column's display does", async () => {
    const expected = [...groups, "Not given"];
    const display = { missing: "Not given" };
    expect(await written({ columns: { category: { display } } }, expected)).toEqual(expected);
  });

  /** The bars' names as written at a size, each with the pixels it takes across. */
  const beside = async (names: readonly string[], width: number, height: number) => {
    const shown = fixtures.makeResult(
      [CATEGORY, TOTAL],
      names.map((name, index): [string, number] => [name, 1000 - index]),
    );
    const { drawing } = await draw("row", shown, {}, { ...staticContext(), width, height });
    if (drawing.kind !== "chart") throw new Error("not a chart");
    return readDrawing(chartToSVG(drawing, { width, height }))
      .labels.filter(({ anchor }) => anchor === "end")
      .map(({ text, x }) => ({ text, from: x - estimateText(text, "12px sans-serif") }));
  };
  const LONG = [
    "Household and garden equipment, imported",
    "Books",
    "Professional kitchen appliances and spare parts",
    "Toys",
  ];

  it("shorten a long name on a phone, and never write it past the edge", async () => {
    const names = await beside([...LONG, "Music", "Art"], 358, 300);
    expect(names).toHaveLength(6);
    for (const { from } of names) expect(from).toBeGreaterThanOrEqual(0);
    for (const [index, name] of [...LONG, "Music", "Art"].entries()) {
      const text = names[index]?.text ?? "";
      if (LONG[0] === name || LONG[2] === name) {
        expect(text).toMatch(/^\S.*…$/);
        expect(name.startsWith(text.slice(0, -1).trimEnd())).toBe(true);
      } else expect(text).toBe(name);
    }
  });

  it("shorten the names of close bars where most are long, every other one named", async () => {
    const long = Array.from({ length: 14 }, (_, index) => `${index + 1}. ${LONG[0]}`);
    const names = await beside(long, 358, 300);
    expect(names).toHaveLength(7);
    for (const { text, from } of names) {
      expect(text.endsWith("…")).toBe(true);
      expect(from).toBeGreaterThanOrEqual(0);
    }
  });

  it("keep room for every name of close bars, whichever is widest", async () => {
    const uneven = Array.from({ length: 24 }, (_, index) =>
      index % 2 === 0 ? `B${index}` : `Warehouse in Rotterdam ${index}`,
    );
    const names = await beside(uneven, 600, 420);
    expect(names.map(({ text }) => text)).toEqual(uneven);
    for (const { from } of names) expect(from).toBeGreaterThanOrEqual(0);
  });
});
