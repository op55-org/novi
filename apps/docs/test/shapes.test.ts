import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { ROOT } from "../src/site.ts";

/**
 * How the reference page finds what a chart draws (`scripts/docs/shapes.mjs`),
 * with charts made up here: that the page says what the real ones do is
 * `reference.test.ts`'s to hold.
 */

interface Column {
  name: string;
  baseType: string;
  role: string;
  kind: string;
  additive?: boolean;
}
interface Result {
  columns: Column[];
  rows: unknown[][];
}
type Fit = { fits: true } | { fits: false; reason: string };
interface Chart {
  name: string;
  suitability: (columns: Column[], stats: Result) => Fit;
  example: () => Promise<{ result: Result }>;
}

const { drawn } = (await import(pathToFileURL(join(ROOT, "scripts/docs/shapes.mjs")).href)) as {
  drawn: (
    chart: Chart,
    tools: object,
  ) => Promise<{ shapes: { words: string }[] | null; needs: string[] }>;
};
const tools = {
  makeResult: (columns: Column[], rows: unknown[][]): Result => ({ columns, rows }),
  resultStats: (result: Result) => result,
  periods: (_from: object, count: number) => Array.from({ length: count }, (_, at) => at * 1000),
};
const read = async (suitability: Chart["suitability"], columns: Partial<Column>[]) => {
  const example = columns.map((column) => ({ kind: "aggregation", ...column })) as Column[];
  const chart: Chart = {
    name: "Made up",
    suitability,
    example: async () => ({ result: { columns: example, rows: [] } }),
  };
  const { shapes, needs } = await drawn(chart, tools);
  return { shapes: shapes?.map(({ words }) => words) ?? null, needs };
};

const NAMES = { name: "country", baseType: "string", role: "dimension", kind: "breakout" };
const NUMBER = { name: "sum", baseType: "float", role: "measure", additive: true };
const names = (columns: Column[]) =>
  columns.filter(({ baseType, role }) => baseType === "string" && role === "dimension");
const numbers = (columns: Column[]) =>
  columns.filter(({ baseType, role }) => baseType !== "string" && role === "measure");
const summed = (columns: Column[]) => columns.some(({ kind }) => kind === "aggregation");

it("names the least a chart draws, and no reason another answer is refused for", async () => {
  // Refuses two groupings of names, in words that are not a need of its own.
  const one = (columns: Column[]): Fit =>
    !summed(columns) || numbers(columns).length === 0 || names(columns).length === 0
      ? { fits: false, reason: "Needs a name and a number." }
      : names(columns).length > 1
        ? { fits: false, reason: "Needs a second grouping that is not a name." }
        : { fits: true };
  expect(await read(one, [NAMES, NUMBER])).toEqual({
    shapes: ["A number by a category"],
    needs: [],
  });
});

it("says what more a chart needs where one change to the values has it refused", async () => {
  const adding = (columns: Column[], { rows }: Result): Fit => {
    if (!summed(columns) || names(columns).length !== 1 || numbers(columns).length === 0) {
      return { fits: false, reason: "Needs a name and a number." };
    }
    const at = columns.findIndex(({ role }) => role === "measure");
    if (rows.some((row) => Number(row[at]) < 0)) {
      return { fits: false, reason: "Needs numbers that are zero or more." };
    }
    if (rows.length < 2) return { fits: false, reason: "Needs two values." };
    return numbers(columns).some(({ additive }) => additive)
      ? { fits: true }
      : { fits: false, reason: "Needs a number that adds up." };
  };
  expect(await read(adding, [NAMES, NUMBER])).toEqual({
    shapes: ["A number by a category"],
    needs: [
      "Needs a number that adds up.",
      "Needs numbers that are zero or more.",
      "Needs two values.",
    ],
  });
});

it("says of a chart that draws anything that it does", async () => {
  expect(await read(() => ({ fits: true }), [NUMBER])).toEqual({ shapes: null, needs: [] });
});

it("fails for a chart whose own example is of no shape it knows", async () => {
  const none = (): Fit => ({ fits: false, reason: "Needs something no shape has." });
  await expect(read(none, [NUMBER])).rejects.toThrow(/Name the shape of Made up's example/);
});
