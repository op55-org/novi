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
  semanticType?: string;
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
  drawn: (chart: Chart, tools: object) => Promise<{ words: string; needs: string[] }[] | null>;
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
  const shapes = await drawn(chart, tools);
  return shapes && Object.fromEntries(shapes.map(({ words, needs }) => [words, needs]));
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
  expect(await read(one, [NAMES, NUMBER])).toEqual({ "A number by a category": [] });
});

it("says how many values a chart draws, and what its numbers have to be", async () => {
  const slices = (columns: Column[], { rows }: Result): Fit => {
    if (!summed(columns) || names(columns).length !== 1 || numbers(columns).length === 0) {
      return { fits: false, reason: "Needs a name and a number." };
    }
    const at = columns.findIndex(({ role }) => role === "measure");
    return rows.some((row) => Number(row[at]) < 0) ||
      rows.length < 3 ||
      rows.length > 24 ||
      !numbers(columns).some(({ additive }) => additive)
      ? { fits: false, reason: "Needs something else." }
      : { fits: true };
  };
  expect(await read(slices, [NAMES, NUMBER])).toEqual({
    "A number by a category": ["3 to 24 categories", "a number that adds up", "none below zero"],
  });
});

it("says of one shape what that shape needs, not what another does", async () => {
  // As a histogram: bins of what adds up, however few, or ten rows of any number.
  const spread = (columns: (Column & { binning?: object })[], { rows }: Result): Fit =>
    columns.some(({ binning }) => binning)
      ? numbers(columns).some(({ additive }) => additive)
        ? { fits: true }
        : { fits: false, reason: "Needs a number that adds up." }
      : !summed(columns) && numbers(columns).length > 0 && rows.length >= 10
        ? { fits: true }
        : { fits: false, reason: "Needs numbers in bins, or rows with a number to bin." };
  const bins = { name: "bin", baseType: "float", role: "dimension", kind: "breakout", binning: {} };
  expect(await read(spread, [bins, NUMBER])).toEqual({
    "A number by bins": ["a number that adds up"],
    "Rows with a number": ["10 or more rows"],
  });
});

it("tries rows with the categories they share apart from how many there are", async () => {
  const compared = (columns: Column[], { rows }: Result): Fit => {
    const at = columns.findIndex(({ name }) => name === "category");
    const some = new Set(rows.map((row) => row[at])).size;
    return !summed(columns) && at !== -1 && numbers(columns).length > 0 && some >= 2
      ? { fits: true }
      : { fits: false, reason: "Needs two categories." };
  };
  expect(
    await read(compared, [
      { ...NAMES, kind: "raw" },
      { ...NUMBER, kind: "raw" },
    ]),
  ).toEqual({
    "Rows with a number and a category": ["2 or more categories"],
  });
});

it("says where rows may not share a time, or only where their numbers add up", async () => {
  const own = (rows: unknown[][], at: number) =>
    new Set(rows.map((row) => row[at])).size === rows.length;
  const times = (columns: Column[], { rows }: Result): Fit => {
    const at = columns.findIndex(({ baseType }) => baseType === "datetime");
    return at !== -1 && numbers(columns).length > 0 && own(rows, at)
      ? { fits: true }
      : { fits: false, reason: "Needs one row for each time." };
  };
  const time = { name: "at", baseType: "datetime", role: "dimension", kind: "raw" };
  expect(await read(times, [time, { ...NUMBER, kind: "raw" }])).toEqual({
    "Rows with a time and a number": ["one row for each time"],
  });

  const steps = (columns: Column[], { rows }: Result): Fit => {
    const at = columns.findIndex(({ name }) => name === "category");
    const adds = numbers(columns).some(({ semanticType }) => semanticType !== "percentage");
    return !summed(columns) && at !== -1 && numbers(columns).length > 0 && (adds || own(rows, at))
      ? { fits: true }
      : { fits: false, reason: "Needs one row for each step." };
  };
  const raw = [
    { ...NAMES, kind: "raw" },
    { ...NUMBER, kind: "raw" },
  ];
  expect(await read(steps, raw)).toEqual({
    "Rows with a number and a category": ["a number that adds up or one row for each category"],
  });
});

it("says of a chart that draws anything that it does", async () => {
  expect(await read(() => ({ fits: true }), [NUMBER])).toBeNull();
});

it("fails for a chart whose own example is of no shape it knows", async () => {
  const none = (): Fit => ({ fits: false, reason: "Needs something no shape has." });
  await expect(read(none, [NUMBER])).rejects.toThrow(/Name the shape of Made up's example/);
});
