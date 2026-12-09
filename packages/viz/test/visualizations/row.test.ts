import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import type { StoredSettings } from "../../src/index.ts";
import { row } from "../../src/visualizations/row/definition.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, render } from "../helpers.ts";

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
});
