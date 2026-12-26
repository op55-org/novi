import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import { DISTINCT_CAP, resultStats } from "../src/index.ts";
import { draw, registry, render } from "./helpers.ts";

/**
 * A chart along an axis fits when each row has a place of its own along it,
 * however many places there are: a daily line over three years is as good
 * as one over two. The statistics count a column's values only so far
 * (`DISTINCT_CAP`), and no answer is "no" because they stopped.
 */

/** The most rows a question's answer holds, unless its server is set otherwise. */
const ROW_LIMIT = 10_000;
const LENGTHS = [DISTINCT_CAP, DISTINCT_CAP + 1, ROW_LIMIT];
const DAY = 86_400_000;

const COUNT = {
  name: "count",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;
const ORDERS = { ...COUNT, name: "orders" } as const;
const AVERAGE = { ...COUNT, name: "average", baseType: "float", additive: false } as const;
const RAW = { name: "total", baseType: "float", kind: "raw", role: "measure" } as const;

/** What may stand along an axis: a column, and the value of each place. */
const AXES = {
  time: {
    column: { name: "day", baseType: "datetime", unit: "day" },
    at: (place: number) => Date.UTC(1995, 0, 1) + place * DAY,
  },
  number: { column: { name: "size", baseType: "integer" }, at: (place: number) => place * 3 },
  name: { column: { name: "team", baseType: "string" }, at: (place: number) => `Team ${place}` },
} as const satisfies Record<string, { column: ColumnSpec; at: (place: number) => unknown }>;
type Along = keyof typeof AXES;

/** A result with `rows` rows, each at a place of its own; with `shared`, the last at the first's. */
function along(
  axis: Along,
  rows: number,
  measures: readonly ColumnSpec[],
  { shared = false, raw = false } = {},
): ResultSet {
  const { column, at } = AXES[axis];
  return makeResult(
    [raw ? { ...column, unit: undefined, kind: "raw" } : column, ...measures],
    Array.from({ length: rows }, (_, row) => [
      at(shared && row === rows - 1 ? 0 : row),
      ...measures.map((_, index) => ((row * 37) % 500) + index + 1),
    ]),
  );
}

const fitOf = (type: string, result: ResultSet) =>
  registry.get(type)?.suitability(result.columns, resultStats(result));

const ONE_ROW = "Needs one row for each value along the axis: summarize the rows by it first.";
const CHARTS: {
  type: string;
  axis: Along;
  measures: readonly ColumnSpec[];
  repeated: string;
}[] = [
  ...["line", "area", "bar"].flatMap((type) =>
    (["time", "number", "name"] as const).map((axis) => ({
      type,
      axis,
      measures: [COUNT],
      repeated: ONE_ROW,
    })),
  ),
  { type: "combo", axis: "time", measures: [COUNT, ORDERS], repeated: ONE_ROW },
  { type: "row", axis: "name", measures: [COUNT], repeated: ONE_ROW },
  {
    type: "trend",
    axis: "time",
    measures: [COUNT],
    repeated: "Needs one row per period: group by one time unit alone.",
  },
  ...(["time", "name"] as const).map((axis) => ({
    type: "waterfall",
    axis,
    measures: [COUNT],
    repeated: "Needs one row for each step: a step of two rows has no one amount to carry.",
  })),
];

describe.each(CHARTS)("a $type along a $axis", ({ type, axis, measures, repeated }) => {
  it.each(LENGTHS)("fits %i rows with a place each", (rows) => {
    expect(fitOf(type, along(axis, rows, measures))).toMatchObject({ fits: true });
  });

  it.each(LENGTHS)("does not fit %i rows of which two share one", (rows) => {
    expect(fitOf(type, along(axis, rows, measures, { shared: true }))).toEqual({
      fits: false,
      reason: repeated,
    });
  });
});

describe("rows of a person's own SQL, which name no grouping", () => {
  it.each(LENGTHS)(
    "draw as a line where %i have a time each, and not where two share one",
    (rows) => {
      expect(fitOf("line", along("time", rows, [RAW], { raw: true }))).toMatchObject({
        fits: true,
      });
      expect(fitOf("line", along("time", rows, [RAW], { raw: true, shared: true }))).toEqual({
        fits: false,
        reason: ONE_ROW,
      });
    },
  );
});

describe("a funnel", () => {
  // Not a chart along an axis: its steps share the chart's height. A misfit takes a saved chart
  // off the page, so what is chosen is drawn, and only the choosing prefers another.
  it.each([
    { kind: "adds up", measure: COUNT, fits: [101, 150, ...LENGTHS] },
    { kind: "does not add up", measure: AVERAGE, fits: [101, 150, DISTINCT_CAP] },
  ])("whose number $kind fits at every length it is drawn", ({ measure, fits }) => {
    for (const steps of fits) {
      expect(fitOf("funnel", along("name", steps, [measure]))).toMatchObject({ fits: true });
    }
  });

  it("does not fit past 1,000 steps of a number that does not add up", () => {
    expect(fitOf("funnel", along("name", DISTINCT_CAP + 1, [AVERAGE]))).toEqual({
      fits: false,
      reason: "Needs 1,000 steps at most.",
    });
  });

  it.each([COUNT, AVERAGE])("saved with 150 steps of $name draws them all", async (measure) => {
    const result = along("name", 150, [measure]);
    const made = await draw("funnel", result, {
      path: ["team"],
      value: measure.name,
      sort: "value",
    });
    expect(made.notices).toEqual([]);
    const drawn = render(made.drawing, result).match(/<title>[^<]*/g) ?? [];
    expect(drawn).toHaveLength(150);
    expect(new Set(drawn).size).toBe(150);
  });

  it.each([COUNT, AVERAGE])("of many steps of $name is not what is recommended", (measure) => {
    for (const steps of [101, 150, DISTINCT_CAP]) {
      const result = along("name", steps, [measure]);
      const stats = resultStats(result);
      const ranked = registry.ranked(result.columns, stats).map((entry) => entry.definition.id);
      expect(registry.automatic(result.columns, stats)).toBe("table");
      expect(ranked.indexOf("table")).toBeLessThan(ranked.indexOf("funnel"));
    }
  });
});

describe("the automatic choice", () => {
  it.each([...LENGTHS, 5_000])(
    "draws %i times or numbers as a line, and names as a table",
    (rows) => {
      const chosen = (axis: Along) => {
        const result = along(axis, rows, [COUNT]);
        return registry.automatic(result.columns, resultStats(result));
      };
      expect([chosen("time"), chosen("number"), chosen("name")]).toEqual(["line", "line", "table"]);
    },
  );
});

// A question saved without a series keeps none of its own: which it draws is decided anew each
// time, by the values as far as they are counted. So past the count a chart draws what it did.
describe("two groupings over a long axis", () => {
  const rows = DISTINCT_CAP + 1;
  const channels = makeResult(
    [AXES.time.column, { name: "channel", baseType: "string" }, COUNT],
    Array.from({ length: rows }, (_, row) => [AXES.time.at(row), row % 2 ? "Web" : "Shop", row]),
  );

  it("draw a line for each channel, though each day has one row", async () => {
    const { settings } = await draw("line", channels);
    expect(settings).toMatchObject({ x: "day", series: "channel" });
  });

  it("stack the channels chosen for an area", async () => {
    const { settings } = await draw("area", channels, { series: "channel" });
    expect(settings).toMatchObject({ x: "day", series: "channel", stack: "stacked" });
  });

  it("draw categories as the bars, in the colors of their products", async () => {
    const result = makeResult(
      [{ name: "category", baseType: "string" }, { name: "product", baseType: "string" }, COUNT],
      Array.from({ length: rows }, (_, row) => [`Category ${row % 5}`, `Product ${row}`, row]),
    );
    const { settings } = await draw("row", result);
    expect(settings).toMatchObject({ x: "category", series: "product" });
  });
});

describe("a chart at the row limit", () => {
  // Within a test's own time limit: each is a small part of a second.
  it.each([
    { type: "auto", axis: "time" as const, drawn: "line" },
    { type: "area", axis: "time" as const, drawn: "area" },
    { type: "bar", axis: "time" as const, drawn: "bar" },
    { type: "row", axis: "name" as const, drawn: "row" },
    { type: "trend", axis: "time" as const, drawn: "trend" },
    { type: "waterfall", axis: "name" as const, drawn: "waterfall" },
  ])("draws every row, asked for as $type", async ({ type, axis, drawn }) => {
    const result = along(axis, ROW_LIMIT, [COUNT]);
    const made = await draw(type, result);
    expect(made.type).toBe(drawn);
    expect(made.notices).toEqual([]);
    expect(render(made.drawing, result).length).toBeGreaterThan(0);
    if (made.drawing.kind !== "chart") return;
    const [marks] = Object.values(made.drawing.marks);
    expect(marks?.table.length).toBeGreaterThanOrEqual(ROW_LIMIT);
  });
});

describe("what is known of a column past the count", () => {
  const known = (values: readonly (string | null)[]) =>
    resultStats(
      makeResult(
        [AXES.name.column],
        values.map((value) => [value]),
      ),
    ).columns.team;
  const names = Array.from({ length: ROW_LIMIT }, (_, row) => `Team ${row}`);

  it("is whether two of its rows agree, wherever they are", () => {
    expect(known(names)).toMatchObject({ distinctCapped: true, unique: true });
    expect(known([...names, "Team 0"])).toMatchObject({ distinctCapped: true, unique: false });
    expect(known(["Team 0", ...names])).toMatchObject({ distinctCapped: true, unique: false });
    // A row with none agrees with no other.
    expect(known([null, ...names, null])).toMatchObject({ unique: true });
  });
});
