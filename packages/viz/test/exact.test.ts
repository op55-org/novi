import type { ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import { createGridModel } from "herceg/grid/model";
import { describe, expect, it } from "vitest";
import { canonicalDigits } from "../src/exact.ts";
import { type ColumnSpec, makeResult } from "../src/fixtures.ts";
import {
  builtinVisualizations,
  clickedValues,
  gridModelOptions,
  noticeTexts,
  resultStats,
  toHercegTable,
} from "../src/index.ts";
import { specOf } from "./accounting.ts";
import { faultsOf } from "./every.ts";
import { draw, itemClick, registry, render } from "./helpers.ts";

/**
 * Numbers a result carries as their digits, whole numbers past 2^53 and
 * decimals of thirty digits: what a column is comes from its type, never
 * from how its values travel. Each is drawn at the nearest double a
 * drawing can place, written digit for digit, and ordered exactly.
 */

const BIG = 2n ** 53n;
const digits = (value: bigint) => value.toString();

const TEAM: ColumnSpec = { name: "team", displayName: "Team", baseType: "string" };
const MONTH: ColumnSpec = {
  name: "month",
  displayName: "Month",
  baseType: "datetime",
  unit: "month",
};
const exact = (name: string, displayName: string, extra: Partial<ColumnSpec> = {}): ColumnSpec => ({
  name,
  displayName,
  baseType: "integer",
  kind: "aggregation",
  additive: true,
  encoding: "string",
  ...extra,
});
const BIG_COLUMN = exact("big", "Big");

/**
 * The hard rows: values each one past the last a double holds (2^53 + 1
 * is drawn where 2^53 is, 2^53 + 3 and 2^53 + 5 at one double), negative
 * ones, decimals that differ in their thirtieth digit, and rows of values
 * to bin and summarize. A measure's values are of one size, so no mark is
 * drawn less than a pixel across.
 */
function hardResults(): { name: string; result: ResultSet }[] {
  return [
    {
      name: "past 2^53 by team",
      result: makeResult(
        [TEAM, BIG_COLUMN],
        [
          ["A", digits(BIG + 1n)],
          ["B", digits(BIG + 3n)],
          ["C", digits(BIG + 5n)],
          ["D", digits(BIG - 1n)],
        ],
      ),
    },
    {
      name: "past 2^53 below zero",
      result: makeResult(
        [TEAM, BIG_COLUMN],
        [
          ["A", digits(-BIG - 1n)],
          ["B", digits(-BIG - 3n)],
          ["C", digits(BIG + 1n)],
        ],
      ),
    },
    {
      name: "past 2^53 by month",
      result: makeResult(
        [MONTH, BIG_COLUMN],
        [
          [Date.UTC(2026, 0, 1), digits(BIG + 1n)],
          [Date.UTC(2026, 1, 1), digits(BIG + 3n)],
          [Date.UTC(2026, 2, 1), digits(BIG + 5n)],
        ],
      ),
    },
    {
      name: "past 2^53 by team and region",
      result: makeResult(
        [TEAM, { name: "region", displayName: "Region", baseType: "string" }, BIG_COLUMN],
        [
          ["A", "North", digits(BIG + 1n)],
          ["A", "South", digits(BIG + 3n)],
          ["B", "North", digits(BIG + 5n)],
          ["B", "South", digits(BIG + 7n)],
        ],
      ),
    },
    {
      name: "two measures past 2^53",
      result: makeResult(
        [TEAM, BIG_COLUMN, exact("other", "Other")],
        [
          ["A", digits(BIG + 1n), digits(BIG + 7n)],
          ["B", digits(BIG + 3n), digits(BIG + 9n)],
          ["C", digits(BIG + 5n), digits(BIG + 11n)],
        ],
      ),
    },
    {
      name: "two measures a digit apart",
      result: makeResult(
        [TEAM, BIG_COLUMN, exact("other", "Other")],
        [
          ["A", digits(BIG), digits(BIG + 1n)],
          ["B", digits(BIG + 1n), digits(BIG + 1n)],
          ["C", digits(BIG + 3n), digits(BIG + 2n)],
        ],
      ),
    },
    {
      name: "decimals of thirty digits",
      result: makeResult(
        [
          TEAM,
          exact("amount", "Amount", { baseType: "decimal", kind: "aggregation", additive: true }),
        ],
        [
          ["A", "123456789012345678901234567890.123"],
          ["B", "123456789012345678901234567890.124"],
          ["C", "123456789012345678901234567889.9"],
        ],
      ),
    },
    {
      name: "rows past 2^53",
      result: makeResult(
        [TEAM, exact("raw", "Raw", { kind: "raw", role: "measure", additive: undefined })],
        Array.from({ length: 12 }, (_, row) => [
          row % 2 === 0 ? "A" : "B",
          digits(BIG + BigInt(row * 2 + 1)),
        ]),
      ),
    },
  ];
}

/** The result with every number carried as digits carried as its nearest double instead. */
function asDoubles(result: ResultSet): ResultSet {
  return {
    ...result,
    columns: result.columns.map((column) =>
      column.encoding === "string" && column.baseType !== "string"
        ? { ...column, encoding: "f64" as const }
        : column,
    ),
    data: result.data.map((data, index) => {
      const column = result.columns[index];
      if (column?.encoding !== "string" || column.baseType === "string" || !Array.isArray(data)) {
        return data;
      }
      return data.map((value) => (typeof value === "string" ? Number(value) : null));
    }),
  };
}

/** The fields each mark of a drawing reads, as its spec names them. */
function fieldsDrawn(drawing: unknown): string[] {
  if (drawing === null || typeof drawing !== "object" || !("kind" in drawing)) return [];
  if (drawing.kind !== "chart" || !("options" in drawing)) return [];
  const options = drawing.options as { marks: unknown[] };
  return options.marks.map((mark) => JSON.stringify(specOf(mark as never) ?? {}));
}

const definitions = builtinVisualizations();

describe("numbers carried as their digits", () => {
  for (const { name, result } of hardResults()) {
    describe(name, () => {
      for (const definition of definitions) {
        const twin = asDoubles(result);
        if (!definition.suitability(twin.columns, resultStats(twin)).fits) continue;

        it(`are what ${definition.id} draws of the same numbers carried as doubles`, async () => {
          expect(definition.suitability(result.columns, resultStats(result)).fits).toBe(true);
          const own = await draw(definition.id, result);
          const doubles = await draw(definition.id, twin);
          expect(own.settings).toEqual(doubles.settings);
          expect(fieldsDrawn(own.drawing).length).toBe(fieldsDrawn(doubles.drawing).length);
        });

        it(`are drawn and written by ${definition.id} as the suite reads them`, async () => {
          const implementation = await registry.load(definition.id);
          expect(faultsOf(implementation, definition.id, result, {})).toEqual([]);
        });
      }
    });
  }

  it("are written digit for digit wherever a chart writes a value of one", async () => {
    const { result } = hardResults()[0] ?? { result: undefined };
    if (result === undefined) throw new Error("no result");
    // 2^53 + 1 is drawn at 2^53, 2^53 + 3 at 2^53 + 4, and 2^53 + 5 next
    // above it: no row is any of those, so none is ever written.
    const atDoubles = ["9,007,199,254,740,992", "9,007,199,254,740,996", "9,007,199,254,740,998"];
    for (const definition of definitions) {
      if (!definition.suitability(result.columns, resultStats(result)).fits) continue;
      const drawn = await draw(definition.id, result);
      const written =
        drawn.drawing.kind === "chart"
          ? (() => {
              const options = { ...drawn.drawing.options, width: 960, height: 540 };
              try {
                return renderToSVG(options, { tooltip: "title" });
              } catch {
                return renderToSVG(options);
              }
            })()
          : render(drawn.drawing, result);
      const messages = noticeTexts(drawn.notices).join(" ");
      const approximate = messages.includes("approximate");
      // Herceg's text alternative says where each text mark stands ("Labels:
      // +5 (x A, y 5)") in the axis' format, which reads no digits: the
      // places of values written over marks are left out of this reading.
      const read = written.replace(/ Labels: [^<]*/g, "");
      for (const text of atDoubles) {
        if (read.includes(text))
          expect(approximate, `${definition.id} writes ${text} without a notice`).toBe(true);
      }
      expect(
        ["9,007,199,254,740,993", "9,007,199,254,740,995", "9,007,199,254,740,997"].some(
          (text) => written.includes(text) || messages.includes(text),
        ),
        `${definition.id} writes none of its values`,
      ).toBe(true);
    }
  });

  it("are written digit for digit where their double is written as another number", async () => {
    // 2^60 is a double, whose shortest decimal is 1152921504606847000.
    const result = makeResult([TEAM, BIG_COLUMN], [["A", digits(2n ** 60n)]]);
    for (const type of ["table", "bar", "number"]) {
      const { drawing } = await draw(type, result);
      const written = render(drawing, result);
      expect(written, type).toContain("1,152,921,504,606,846,976");
      expect(written, type).not.toContain("1,152,921,504,606,847,000");
    }
  });

  it("sort by their values in a table, however many digits they have", async () => {
    const result = makeResult(
      [TEAM, exact("amount", "Amount", { baseType: "decimal" }), exact("count", "Count")],
      [
        ["A", "123456789012345678901234567890.123", digits(BIG + 1n)],
        ["B", "-5", "10"],
        ["C", "123456789012345678901234567890.12", "2"],
        ["D", "9.5", digits(BIG)],
        ["E", "-123456789012345678901234567890", digits(-BIG - 1n)],
      ],
    );
    const drawn = await draw("table", result);
    if (drawn.drawing.kind !== "grid") throw new Error("not a table");
    const model = createGridModel(gridModelOptions(drawn.drawing, toHercegTable(result)));
    const teams = () =>
      Array.from({ length: model.rowCount }, (_, row) => model.cellAt(row, 0).text);
    model.setSort([{ field: "count", order: "ascending" }]);
    expect(teams()).toEqual(["E", "C", "B", "D", "A"]);
    model.setSort([{ field: "count", order: "descending" }]);
    expect(teams()).toEqual(["A", "D", "B", "C", "E"]);
    model.setSort([{ field: "amount", order: "ascending" }]);
    expect(teams()).toEqual(["E", "B", "D", "C", "A"]);
    model.setSort([{ field: "amount", order: "descending" }]);
    expect(teams()).toEqual(["A", "C", "D", "B", "E"]);
  });

  it("are read at the cost of their length, zeroes inside or not", () => {
    // PostgreSQL keeps 16,383 digits after the point.
    const zeroes = `0.1${"0".repeat(16_381)}1`;
    expect(canonicalDigits(`${zeroes}00`)).toBe(zeroes);
    const least = (text: string) =>
      Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = performance.now();
          canonicalDigits(text);
          return performance.now() - start;
        }),
      );
    // Work that starts again at each zero is thousands of times that of other digits.
    expect(least(zeroes) / least(`0.${"1".repeat(16_383)}`)).toBeLessThan(50);
  });

  it("order a chart's categories by their values exactly", async () => {
    const result = makeResult(
      [TEAM, BIG_COLUMN],
      [
        ["A", digits(BIG + 1n)],
        ["B", digits(BIG)],
        ["C", digits(BIG + 3n)],
        ["D", digits(BIG + 2n)],
      ],
    );
    const drawn = await draw("bar", result, { sort: "descending" });
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.options.x).toMatchObject({ domain: ["C", "D", "A", "B"] });
  });

  it("travel as their digits when clicked", async () => {
    const result = makeResult(
      [TEAM, BIG_COLUMN],
      [
        ["A", digits(BIG + 1n)],
        ["B", digits(BIG + 3n)],
      ],
    );
    const drawn = await draw("bar", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const info = drawn.drawing.marks.bar;
    if (info === undefined) throw new Error("no bar mark");
    const click = itemClick(info.table, { markId: "bar", row: 0, groups: [] });
    expect(clickedValues(click, { drawing: drawn.drawing, result })).toEqual([
      { column: "team", value: "A" },
      { column: "big", value: digits(BIG + 1n) },
    ]);
  });

  it("are measures beside numbers carried as doubles: a chart of both draws both", async () => {
    // The reviewer's rows: `small` alone was drawn, and nothing said so.
    const result = makeResult(
      [
        TEAM,
        {
          name: "small",
          displayName: "Small",
          baseType: "float",
          kind: "aggregation",
          additive: true,
        },
        BIG_COLUMN,
      ],
      [
        ["a", 1, digits(BIG + 1n)],
        ["b", 2, digits(BIG)],
      ],
    );
    const drawn = await draw("bar", result);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    expect(drawn.drawing.options.marks.map((mark) => specOf(mark)?.y)).toEqual([["small", "big"]]);
    expect(drawn.notices).toEqual([]);
  });
});
