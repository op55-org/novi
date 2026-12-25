// The shapes an answer can have, for saying in the guide which of them each
// chart draws. A shape is what a question gives: its groupings and what it
// measures, or rows as they are. Every one is made into an answer and shown
// to the registry, so what the page says of a chart is what the chart's own
// `suitability` accepts, whatever charts there are.

/** What a shape is made of: the words for it, its column, and its value in a row. */
const PARTS = {
  // Groupings.
  category: { column: { name: "category", baseType: "string" }, many: true },
  second: { column: { name: "status", baseType: "string" }, many: true },
  third: { column: { name: "channel", baseType: "string" }, many: true },
  month: { column: { name: "month", baseType: "date", unit: "month" }, many: true },
  bin: {
    column: { name: "bin", baseType: "float", binning: { width: 20, origin: 0 } },
    many: true,
  },
  latitude: { column: { name: "latitude", baseType: "float", semanticType: "latitude" } },
  longitude: { column: { name: "longitude", baseType: "float", semanticType: "longitude" } },
  // Measures.
  number: { column: { name: "sum_total", baseType: "float", additive: true }, measure: true },
  another: { column: { name: "count", baseType: "integer", additive: true }, measure: true },
  text: { column: { name: "max_title", baseType: "string" }, measure: true },
  ...Object.fromEntries(
    ["open", "high", "low", "close"].map((name) => [
      name,
      { column: { name, baseType: "float" }, measure: true },
    ]),
  ),
};

/** Every shape the page knows, by what it is made of; `rows` are not summarized. */
export const SHAPES = [
  { words: "One number", of: ["number"] },
  { words: "Two numbers", of: ["number", "another"] },
  { words: "A number by a category", of: ["category", "number"] },
  { words: "A number by month or another unit of time", of: ["month", "number"] },
  { words: "A number by bins", of: ["bin", "number"] },
  { words: "A number by two categories", of: ["category", "second", "number"] },
  { words: "A number by time and a category", of: ["month", "category", "number"] },
  { words: "A number by three categories", of: ["category", "second", "third", "number"] },
  { words: "Two numbers by a category", of: ["category", "number", "another"] },
  { words: "Two numbers by time", of: ["month", "number", "another"] },
  {
    words: "Four numbers by time: an open, a high, a low, and a close",
    of: ["month", "open", "high", "low", "close"],
  },
  {
    words: "Text, such as the latest title, by two categories",
    of: ["category", "second", "text"],
  },
  { words: "Text by a category", of: ["category", "text"] },
  { words: "Text by time and a category", of: ["month", "category", "text"] },
  { words: "A latitude and a longitude", of: ["latitude", "longitude"] },
  { words: "Rows of text alone", of: ["category"], rows: true },
  { words: "Rows with a number", of: ["number"], rows: true },
  { words: "Rows with two numbers", of: ["number", "another"], rows: true },
  { words: "Rows with a number and a category", of: ["category", "number"], rows: true },
  { words: "Rows with a time and a number", of: ["month", "number"], rows: true },
  { words: "Rows with a latitude and a longitude", of: ["latitude", "longitude"], rows: true },
];

/**
 * One thing changed about the values of an answer, its shape kept: what a
 * chart refuses then is a need of its own, in the words its picker uses.
 */
export const CHANGES = {
  "numbers that do not add up": { averaged: true },
  "numbers below zero": { negative: true },
  "one group": { groups: 1 },
  "two groups": { groups: 2 },
  "a hundred groups": { groups: 100 },
};

const CATEGORY_NAMES = (index) => `Category ${index + 1}`;

/** An answer of a shape: `groups` values of each grouping, or that many rows. */
export function answerOf(shape, { makeResult, periods }, change = {}) {
  const groups = change.groups ?? (shape.rows ? 40 : 6);
  const months = periods({ year: 2020, month: 1 }, groups, "month");
  const parts = shape.of.map((name) => ({ name, ...PARTS[name] }));
  const columns = parts.map(({ name, column, measure }) => ({
    ...column,
    kind: shape.rows ? "raw" : measure ? "aggregation" : "breakout",
    role: measure ? "measure" : "dimension",
    ...(change.averaged && column.additive ? { additive: false } : {}),
    // A column of the rows holds single times, truncated to no unit.
    ...(shape.rows && name === "month" ? { baseType: "datetime", unit: undefined } : {}),
  }));
  const value = (name, index) => {
    if (name === "month") return months[index];
    if (name === "bin") return index * 20;
    if (name === "latitude") return 45 + (index % 10);
    if (name === "longitude") return 15 + (index % 10);
    if (name === "text") return `Title ${index}`;
    if (PARTS[name].measure) return (change.negative && index === 0 ? -1 : 1) * (10 + index);
    return CATEGORY_NAMES(index);
  };
  const grouped = parts.filter((part) => part.many && !shape.rows);
  // Rows repeat their categories, as orders do; each kept time is its own.
  const rows = shape.rows
    ? Array.from({ length: groups }, (_, row) =>
        parts.map(({ name }) => (name === "category" ? value(name, row % 6) : value(name, row))),
      )
    : grouped.length === 0
      ? [parts.map(({ name }) => value(name, 0))]
      : crossed(grouped.map(() => groups)).map((at, row) =>
          parts.map((part) => {
            const group = grouped.indexOf(part);
            return group === -1 ? value(part.name, row) : value(part.name, at[group]);
          }),
        );
  return makeResult(columns, rows);
}

/** Every combination of one index below each count, the last changing fastest. */
function crossed(counts) {
  return counts.reduce(
    (all, count) => all.flatMap((at) => Array.from({ length: count }, (_, next) => [...at, next])),
    [[]],
  );
}

const NUMBERS = ["number", "another"];
const isNumber = (part) =>
  PARTS[part].measure ? part !== "text" : ["latitude", "longitude"].includes(part);

/**
 * Whether an answer of one shape has all of another: its groupings, and as
 * many numbers, whichever they are (a price is a number).
 */
export function holds(large, small) {
  if (Boolean(small.rows) !== Boolean(large.rows)) return false;
  const named = small.of.filter((part) => !NUMBERS.includes(part));
  const spare = large.of.filter((part) => isNumber(part) && !named.includes(part));
  return (
    named.every((part) => large.of.includes(part)) && spare.length >= small.of.length - named.length
  );
}

/** The shape of an answer given, such as a chart's own example. */
export function shapeOf({ columns }) {
  const spare = { names: ["category", "second", "third"], numbers: [...NUMBERS] };
  const partOf = ({ name, baseType, binning, role, semanticType }) => {
    if (binning) return "bin";
    if (name in PARTS && PARTS[name].measure) return name;
    if (["latitude", "longitude"].includes(semanticType)) return semanticType;
    if (["date", "datetime"].includes(baseType)) return role === "measure" ? "text" : "month";
    if (["string", "boolean"].includes(baseType))
      return role === "measure" ? "text" : spare.names.shift();
    if (semanticType === "key") return undefined;
    // A whole number grouped by, such as an hour of the day, stands as names do.
    return role === "dimension" ? spare.names.shift() : spare.numbers.shift();
  };
  return {
    of: [...new Set(columns.map(partOf).filter((part) => part !== undefined))],
    rows: !columns.some(({ kind }) => kind === "aggregation" || kind === "breakout"),
  };
}

/**
 * What a chart draws: the smallest shapes it accepts (every other one it
 * accepts holds one of them), null where it draws any; and what more it
 * needs of their values, in its own words: each is what it says when one
 * thing is changed about every such shape the change can be made to.
 * Fails where the chart's own example is of no shape found: `SHAPES` then
 * lacks one the page has to name.
 */
export async function drawn(definition, tools) {
  const refusal = (result) => {
    const fit = definition.suitability(result.columns, tools.resultStats(result));
    return fit.fits ? null : fit.reason;
  };
  const accepted = SHAPES.filter((shape) => refusal(answerOf(shape, tools)) === null);
  const smallest = accepted.filter(
    (shape) => !accepted.some((other) => other !== shape && holds(shape, other)),
  );
  const { result: example } = await definition.example();
  if (!smallest.some((shape) => holds(shapeOf(example), shape))) {
    throw new Error(
      `Name the shape of ${definition.name}'s example in SHAPES (scripts/docs/shapes.mjs).`,
    );
  }
  const needs = Object.values(CHANGES).flatMap((change) => {
    const reasons = smallest
      .filter((shape) => applies(change, shape))
      .map((shape) => refusal(answerOf(shape, tools, change)));
    return reasons.length > 0 && reasons.every((reason) => reason !== null) ? reasons : [];
  });
  return {
    shapes: accepted.length === SHAPES.length ? null : smallest,
    needs: [...new Set(needs)],
  };
}

/** Whether a change can be made to a shape: rows have no groups, and text no sign. */
function applies(change, shape) {
  if (change.groups !== undefined) return shape.rows || shape.of.some((part) => PARTS[part].many);
  if (change.averaged) return !shape.rows && shape.of.some((part) => PARTS[part].column.additive);
  return shape.of.some((part) => PARTS[part].measure && part !== "text");
}
