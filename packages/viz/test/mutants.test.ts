import type { ResultSet } from "@novi/core";
import { bar, rule } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import {
  type BuildInput,
  type ChartDrawing,
  chartTable,
  type Drawing,
  type VisualizationImplementation,
} from "../src/index.ts";
import { crossBases } from "./cross.ts";
import { faultsOf } from "./every.ts";
import { registry } from "./helpers.ts";

/**
 * The suite's checker (`faultsOf`, as `every.ts` runs it) against charts
 * made to be wrong: each is a built-in visualization changed in one way,
 * and each must fail, for the reason it is wrong. They stay here so a
 * checker that stops seeing a kind of wrong drawing fails too.
 */

type Build = (input: BuildInput<unknown>) => Drawing;

/** A built-in visualization whose drawing is changed by `change`. */
async function changed(
  id: string,
  change: (input: BuildInput<unknown>, build: Build) => Drawing,
): Promise<VisualizationImplementation> {
  const own = (await registry.load(id)) as VisualizationImplementation;
  const build: Build = (input) => own.build(input);
  return { ...own, build: (input) => change(input, build) };
}

/** The build input over another result: the drawing shows it, the checker reads the first. */
function over(input: BuildInput<unknown>, result: ResultSet): BuildInput<unknown> {
  return { ...input, result, table: chartTable(result) };
}

/** A result with its rows changed, columns kept. */
function withRows(result: ResultSet, rows: (readonly (string | number | null)[])[]): ResultSet {
  return fixtures.makeResult(
    result.columns.map((column) => ({
      name: column.name,
      displayName: column.displayName,
      baseType: column.baseType,
      ...(column.unit ? { unit: column.unit } : {}),
      ...(column.kind ? { kind: column.kind } : {}),
    })),
    rows,
  );
}

const base = (name: string): ResultSet => {
  const found = crossBases().find((entry) => entry.name === name);
  if (!found) throw new Error(`no result named ${name}`);
  return found.result;
};

/** Counts by team: A 3, B 10, C 6. */
const byTeam = () => base("count by team");
/** Counts by month, three months. */
const byMonth = () => base("count by month");

const chart = (drawing: Drawing): ChartDrawing => {
  if (drawing.kind !== "chart") throw new Error("not a chart");
  return drawing;
};

describe("charts made to be wrong", () => {
  it("one that scales its values fails: its bars are not the values' lengths", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            ["A", 4.5],
            ["B", 15],
            ["C", 9],
          ]),
        ),
      ),
    );
    expect(faultsOf(mutant, "bar", result, {})).toEqual([
      expect.stringContaining("have no bar of their length"),
    ]);
  });

  it("one that draws nothing fails: its rows are neither drawn nor counted", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => build(over(input, withRows(result, []))));
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("bar shows 0 of 3 rows; the issues count 0");
  });

  it("one that drops a row fails: the row is neither drawn nor counted", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            ["A", 3],
            ["B", 10],
          ]),
        ),
      ),
    );
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("bar shows 2 of 3 rows; the issues count 0");
  });

  it("one that covers a bar with another fails: two bars are drawn over each other", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      const info = drawing.marks.bar;
      if (!info) throw new Error("no bar mark");
      // The same bars again, declared as a mark of the result's rows.
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: [
            ...drawing.options.marks,
            bar(info.table, { id: "again", x: "team", y: "count" }),
          ],
        },
        marks: { ...drawing.marks, again: info },
      };
    });
    const faults = faultsOf(mutant, "bar", result, {});
    expect(faults).toContain("two bars are drawn over each other");
  });

  it("one that draws the rows in another order fails: the line follows another order", async () => {
    const result = byMonth();
    const months = fixtures.periods({ year: 2026, month: 1 }, 3, "month");
    // The same values, each at another month.
    const mutant = await changed("line", (input, build) =>
      build(
        over(
          input,
          withRows(result, [
            [months[0] ?? null, 10],
            [months[1] ?? null, 6],
            [months[2] ?? null, 3],
          ]),
        ),
      ),
    );
    expect(faultsOf(mutant, "line", result, {})).toEqual([
      "the line's values follow another order than the rows' along the axis",
    ]);
  });

  it("one that clips its bars unsaid fails: bars pass the plot's edge", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        options: { ...drawing.options, y: { ...drawing.options.y, domain: [0, 5] } },
      };
    });
    expect(faultsOf(mutant, "bar", result, {})).toContain(
      "2 bars pass the plot's edge, and no issue says so",
    );
  });

  it("one that draws a mark it does not declare fails", async () => {
    const result = byTeam();
    const mutant = await changed("bar", (input, build) => {
      const drawing = chart(build(input));
      return {
        ...drawing,
        options: {
          ...drawing.options,
          marks: [...drawing.options.marks, rule({ id: "extra", y: 4 })],
        },
      };
    });
    expect(faultsOf(mutant, "bar", result, {})).toEqual([
      "a rule mark is drawn that the drawing does not declare",
    ]);
  });

  it("the visualizations as they are pass", async () => {
    for (const [id, result] of [
      ["bar", byTeam()],
      ["line", byMonth()],
    ] as const) {
      const own = (await registry.load(id)) as VisualizationImplementation;
      expect(faultsOf(own, id, result, {}), id).toEqual([]);
    }
  });
});
