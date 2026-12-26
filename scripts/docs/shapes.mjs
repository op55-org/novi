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
  day: { column: { name: "day", baseType: "date", unit: "day" }, many: true },
  end: { column: { name: "end", baseType: "date" }, many: true },
  country: {
    column: { name: "country", baseType: "string", semanticType: "country" },
    many: true,
  },
  bin: {
    column: { name: "bin", baseType: "float", binning: { width: 20, origin: 0 } },
    many: true,
  },
  bins: {
    column: { name: "bins", baseType: "float", binning: { width: 20, origin: 0 } },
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

/** What some groupings are too: a chart that draws a number by any category draws one by country. */
const ALSO = { country: "category", day: "month" };

/** Every shape the page knows, by what it is made of; `rows` are not summarized. */
export const SHAPES = [
  { words: "One number", of: ["number"] },
  { words: "Two numbers", of: ["number", "another"] },
  { words: "A number by a category", of: ["category", "number"] },
  { words: "A number by month or another unit of time", of: ["month", "number"] },
  { words: "A number by day", of: ["day", "number"] },
  { words: "A number by country", of: ["country", "number"] },
  { words: "A number by bins", of: ["bin", "number"] },
  { words: "A number by two sets of bins", of: ["bin", "bins", "number"] },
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
  {
    words: "Rows with a start, an end, and a category",
    of: ["category", "month", "end"],
    rows: true,
  },
  { words: "Rows with a latitude and a longitude", of: ["latitude", "longitude"], rows: true },
];

const CATEGORY_NAMES = (index) => `Category ${index + 1}`;

/** How many values each grouping of an answer has, and how many rows one of rows has, unless told. */
const GROUPS = 6;
const ROWS = 40;

/**
 * An answer of a shape: `groups` values of each grouping, or `rows` rows
 * that share as many categories and half as many times (each row of its
 * own with `unique`); with numbers that do not add up (`averaged`: averages
 * in a summary, percentages in rows), or one below zero (`negative`).
 */
export function answerOf(shape, { makeResult, periods }, change = {}) {
  const groups = change.groups ?? GROUPS;
  const count = change.rows ?? ROWS;
  const months = periods({ year: 2020, month: 1 }, shape.rows ? count : groups, "month");
  const days = periods({ year: 2020, month: 1 }, groups, "day");
  const parts = shape.of.map((name) => ({ name, ...PARTS[name] }));
  const columns = parts.map(({ name, column: { additive, ...column }, measure }) => ({
    ...column,
    kind: shape.rows ? "raw" : measure ? "aggregation" : "breakout",
    role: measure ? "measure" : "dimension",
    // A summary says whether its numbers add up; a column of a table is judged by what it holds.
    ...(additive && !shape.rows ? { additive: !change.averaged } : {}),
    ...(additive && shape.rows && change.averaged ? { semanticType: "percentage" } : {}),
    // A column of the rows holds single times, truncated to no unit.
    ...(shape.rows && (name === "month" || name === "end")
      ? { baseType: "datetime", unit: undefined }
      : {}),
  }));
  const value = (name, index) => {
    // Rows share a start two by two, so each ends no earlier than it starts.
    if (name === "month" || name === "end") return months[index];
    if (name === "day") return days[index];
    if (name === "bin" || name === "bins") return index * 20;
    if (name === "latitude") return 45 + (index % 10);
    if (name === "longitude") return 15 + (index % 10);
    if (name === "text") return `Title ${index}`;
    if (PARTS[name].measure) return (change.negative && index === 0 ? -1 : 1) * (10 + index);
    return CATEGORY_NAMES(index);
  };
  const grouped = parts.filter((part) => part.many && !shape.rows);
  // Rows repeat their categories and times, as orders do.
  const shared = (name, row) => {
    if (change.unique) return row;
    return name === "category" ? row % groups : name === "month" ? Math.floor(row / 2) : row;
  };
  const rows = shape.rows
    ? Array.from({ length: count }, (_, row) =>
        parts.map(({ name }) => value(name, shared(name, row))),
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
  const parts = new Set(large.of.flatMap((part) => [part, ALSO[part] ?? part]));
  const named = small.of.filter((part) => !NUMBERS.includes(part));
  const spare = large.of.filter((part) => isNumber(part) && !named.includes(part));
  return named.every((part) => parts.has(part)) && spare.length >= small.of.length - named.length;
}

/** The shape of an answer given, such as a chart's own example. */
export function shapeOf({ columns }) {
  const spare = {
    names: ["category", "second", "third"],
    numbers: [...NUMBERS],
    bins: ["bin", "bins"],
    times: ["month", "end"],
  };
  const partOf = ({ name, baseType, binning, role, semanticType, unit }) => {
    if (binning) return spare.bins.shift();
    if (name in PARTS && PARTS[name].measure) return name;
    if (["latitude", "longitude"].includes(semanticType)) return semanticType;
    if (["date", "datetime"].includes(baseType)) {
      if (role === "measure") return "text";
      const time = spare.times.shift();
      return unit === "day" && time === "month" ? [time, "day"] : time;
    }
    if (semanticType === "country") return ["country", spare.names.shift()];
    if (["string", "boolean"].includes(baseType))
      return role === "measure" ? "text" : spare.names.shift();
    if (semanticType === "key") return undefined;
    // A whole number grouped by, such as an hour of the day, stands as names do.
    return role === "dimension" ? spare.names.shift() : spare.numbers.shift();
  };
  return {
    of: [...new Set(columns.flatMap(partOf).filter((part) => part !== undefined))],
    rows: !columns.some(({ kind }) => kind === "aggregation" || kind === "breakout"),
  };
}

/** What an answer is counted in, by its grouping. */
const COUNTED = {
  category: "categories",
  month: "periods",
  day: "days",
  country: "countries",
  bin: "bins",
};
/** The most that is tried of anything: a chart that takes as many is said to have no most. */
const MANY = 100;

/**
 * What a chart draws: the smallest shapes it accepts (every other one it
 * accepts holds one of them), null where it draws any. Each comes with
 * what this chart needs of an answer of that shape, found by changing one
 * thing about it and asking again: the fewest and the most rows, or values
 * of its groupings, that it draws, whether rows may share a category or a
 * time, and whether its numbers have to add up or be zero or more. So what is said of one shape is never said of
 * another. Fails where the chart's own example is of no shape found:
 * `SHAPES` then lacks one the page has to name.
 */
export async function drawn(definition, tools) {
  const fits = (shape, change) => {
    const result = answerOf(shape, tools, change);
    return definition.suitability(result.columns, tools.resultStats(result)).fits;
  };
  // Rows that repeat a category or a time are the common case; a chart may take only the other.
  const usual = (shape) =>
    [{}, ...(shape.rows ? [{ unique: true }] : [])].find((change) => fits(shape, change));
  const accepted = SHAPES.filter((shape) => usual(shape) !== undefined);
  const smallest = accepted.filter(
    (shape) => !accepted.some((other) => other !== shape && holds(shape, other)),
  );
  const { result: example } = await definition.example();
  if (!smallest.some((shape) => holds(shapeOf(example), shape))) {
    throw new Error(
      `Name the shape of ${definition.name}'s example in SHAPES (scripts/docs/shapes.mjs).`,
    );
  }
  if (accepted.length === SHAPES.length) return null;
  return smallest.map((shape) => ({
    words: shape.words,
    needs: needsOf(shape, fits, usual(shape)),
  }));
}

/** What a chart needs of an answer of one shape, in words; `usual` is what it draws of that shape. */
function needsOf(shape, fitsWith, usual) {
  const fits = (change) => fitsWith(shape, { ...usual, ...change });
  const needs = [];
  const groupings = shape.of.filter((part) => PARTS[part].many);
  const [grouping] = groupings;
  const ownRow = `one row for each ${grouping === "month" ? "time" : "category"}`;
  if (usual.unique) needs.push(ownRow);
  if (grouping !== undefined && !shape.rows) {
    // With three groupings or more, a hundred values of each would be a million rows.
    const range = rangeOf((groups) => fits({ groups }), GROUPS, groupings.length > 2 ? 20 : MANY);
    needs.push(...rangeWords(range, groupings.length > 1 ? "of each" : COUNTED[grouping]));
  } else if (shape.rows) {
    const rows = rangeOf((count) => fits({ rows: count }), ROWS, MANY);
    const shared = grouping === "category" && !usual.unique;
    const range = shared
      ? rangeOf((groups) => fits({ groups, rows: Math.max(ROWS, groups) }), GROUPS, MANY)
      : { least: 1, most: null };
    needs.push(...rangeWords(range, COUNTED.category));
    // Fewer rows than that hold fewer categories, which is said already.
    if (rows.least > range.least || rows.most !== null) needs.push(...rangeWords(rows, "rows"));
  }
  const numbers = shape.of.filter((part) => PARTS[part].measure && part !== "text");
  if (numbers.some((part) => PARTS[part].column.additive) && !fits({ averaged: true })) {
    const addsUp = numbers.length > 1 ? "numbers that add up" : "a number that adds up";
    // What is drawn as a sum of the rows that share a place takes any number where none do.
    const alone =
      grouping !== undefined &&
      shape.rows &&
      [ROWS, GROUPS].some((rows) => fits({ averaged: true, unique: true, rows }));
    needs.push(alone ? `${addsUp} or ${ownRow}` : addsUp);
  }
  if (numbers.length > 0 && !fits({ negative: true })) needs.push("none below zero");
  return needs;
}

/**
 * The fewest and the most of something a chart draws, where it draws
 * `usual`: each step down and up from there is tried, up to `limit`, which
 * stands for no most.
 */
function rangeOf(fitsWith, usual, limit) {
  let least = usual;
  while (least > 1 && fitsWith(least - 1)) least--;
  if (fitsWith(limit)) return { least, most: null };
  let most = usual;
  while (fitsWith(most + 1)) most++;
  return { least, most };
}

/** A range in words, or none where any count will do. */
function rangeWords({ least, most }, counted) {
  if (most !== null) return [`${least} to ${most} ${counted}`];
  return least > 1 ? [`${least} or more ${counted}`] : [];
}
