import { renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";
import { makeResult } from "../src/fixtures.ts";
import { drawWith } from "../src/index.ts";
import { faultsOf, heldToSuite } from "./every.ts";
import { registry, staticContext } from "./helpers.ts";
import { KNOWN, type KnownFault } from "./known.ts";

/**
 * The faults the suite finds and that are not mended yet (`known.ts`),
 * each kept as a skipped test under its name and reason: mended, its test
 * passes, and the suite fails until its entry is taken out.
 */
describe("known faults of the built-in visualizations", () => {
  for (const entry of KNOWN) {
    it.skip(`${entry.name} (${entry.reason})`, async () => {
      const { type, result, settings } = entry.example;
      const implementation = await registry.load(type);
      expect(() =>
        drawWith(implementation, type, result(), settings, staticContext()),
      ).not.toThrow();
      expect((await exampleFaults(entry)).filter((fault) => entry.fault.test(fault))).toEqual([]);
    });
  }

  it("each shows its fault in its example", async () => {
    for (const entry of KNOWN) {
      const faults = await exampleFaults(entry);
      expect(
        faults.some((fault) => entry.fault.test(fault)),
        entry.name,
      ).toBe(true);
    }
  });
});

/** What the suite finds in a known fault's example. */
async function exampleFaults(entry: KnownFault): Promise<string[]> {
  const { type, result, settings, every } = entry.example;
  const implementation = await registry.load(type);
  if (every !== true) return faultsOf(implementation, type, result(), settings);
  const held = heldToSuite(
    implementation,
    type,
    [{ name: "example", result: result() }],
    () => true,
  );
  return held.faults.map(({ fault }) => fault);
}

/** A grouping by name and a count, for the cases below. */
const named = { name: "team", displayName: "Team", baseType: "string" } as const;
const counted = {
  name: "count",
  displayName: "Count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;

/** A chart drawn as the suite draws it, with the items Herceg lists of it. */
async function listed(type: string, result: ReturnType<typeof makeResult>, settings = {}) {
  const implementation = await registry.load(type);
  const drawn = drawWith(implementation, type, result, settings, staticContext());
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  const { output, items } = renderToSVG(
    { ...drawn.drawing.options, width: 640, height: 360 },
    { report: "items" },
  );
  return { faults: faultsOf(implementation, type, result, settings), svg: output, items };
}

describe("faults once known, which Herceg mended", () => {
  it("a funnel writes a stage of less than a twentieth of a percent of the first as more than 0%", async () => {
    const result = makeResult(
      [named, counted],
      [
        ["Visits", 100_000],
        ["Bought", 30],
      ],
    );
    const { faults, svg } = await listed("funnel", result);
    expect(faults).toEqual([]);
    expect(svg).toContain("0.03%");
  });

  it("a bar far past an end set for its axis keeps its base, and is listed", async () => {
    const result = makeResult(
      [named, counted],
      [
        ["A", 3],
        ["B", 1e18],
        ["C", 4],
      ],
    );
    const { faults, items } = await listed("bar", result, { yMax: 6.5 });
    expect(faults).toEqual([]);
    expect(items.map((item) => item.rows)).toEqual([[0], [1], [2]]);
  });

  it("a bar, a row, a line, and an area chart of 5,000 names place every one", async () => {
    const result = makeResult(
      [named, counted],
      Array.from({ length: 5000 }, (_, index) => [`Team ${index + 1}`, 1 + ((index * 37) % 101)]),
    );
    for (const type of ["bar", "row", "line", "area"]) {
      expect((await listed(type, result)).faults, type).toEqual([]);
    }
  });

  it("a treemap of 5,000 groups draws and lists every one", async () => {
    const result = makeResult(
      [named, counted],
      Array.from({ length: 5000 }, (_, index) => [`Team ${index + 1}`, 1 + ((index * 37) % 101)]),
    );
    const { faults, items } = await listed("treemap", result);
    expect(faults).toEqual([]);
    expect(items.filter((item) => item.rows.length === 1)).toHaveLength(5000);
  });
});
