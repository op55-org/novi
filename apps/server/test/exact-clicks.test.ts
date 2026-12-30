import { DatabaseSync } from "node:sqlite";
import {
  type BaseType,
  type ClickedValue,
  call,
  col,
  lit,
  metadataFrom,
  type NamedExpr,
  type ResultSet,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
  valueAt,
} from "@novi/core";
import { drillChoices, drills, resolve } from "@novi/query";
import { compile, sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  clickedValues,
  createVisualizationRegistry,
  drawVisualization,
  type StoredSettings,
} from "@novi/viz";
import { type ColumnSpec, itemsBetweenShops, makeResult } from "@novi/viz/fixtures";
import { type ItemTarget, renderToSVG } from "herceg";
import { describe, expect, it } from "vitest";

/**
 * Clicks on what a chart works out itself (the cells of a density, a
 * network's things, the groups of a tree), followed on SQLite to the
 * source rows they select, where a double or a grouping alone would say
 * others: whole numbers past 2^53, counts with a condition of their own,
 * and links that are not drawn. `chart-clicks.test.ts` follows every
 * chart's clicks over ordinary rows.
 */

const COLUMNS: [string, BaseType][] = [
  ["id", "integer"],
  ["src", "string"],
  ["dst", "string"],
  ["x", "float"],
  ["y", "float"],
  ["large", "integer"],
];

/** Rows 1 and 2 are alike but for a number no double tells apart to the last digit; row 4 links B to itself. */
const ROWS = [
  [1, "A", "B", 1, 1, 9007199254740980n],
  [2, "A", "B", 1, 1, 9007199254740999n],
  [3, "A", "C", 1, 4, 9007199254741050n],
  [4, "B", "B", 3, 4, 9007199254741040n],
] as const;

const MOVE_COLUMNS: [string, BaseType][] = [
  ["id", "integer"],
  ["from_shop", "string"],
  ["to_shop", "string"],
  ["items", "integer"],
];

/** The moves behind the network's own example, each of its links' items in two of them. */
const MOVES = (() => {
  const { data, rowCount } = itemsBetweenShops();
  return Array.from({ length: 2 * rowCount }, (_, at) => {
    const link = Math.floor(at / 2);
    const [from, to, items] = data.map((column) => valueAt(column, link));
    const first = Math.floor(Number(items) / 3);
    return {
      id: at + 1,
      from: String(from),
      to: String(to),
      items: at % 2 === 0 ? first : Number(items) - first,
    };
  });
})();

const described = (name: string, columns: [string, BaseType][]) => ({
  schema: null,
  name,
  displayName: name,
  columns: columns.map(([name, baseType]) => ({
    name,
    displayName: name,
    baseType,
    databaseType: null,
    semanticType: name === "id" ? ("key" as const) : null,
    temporalStorage: null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible" as const,
    display: null,
    fingerprint: null,
  })),
});

const metadata = metadataFrom([described("facts", COLUMNS), described("moves", MOVE_COLUMNS)]);

const db = new DatabaseSync(":memory:");
const own = { deterministic: true, directOnly: true, useBigIntArguments: true };
for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar)) {
  db.function(name, own, fn as never);
}
for (const [name, aggregate] of Object.entries(SQLITE_FUNCTIONS.aggregate)) {
  db.aggregate(name, { ...own, ...aggregate } as never);
}
db.exec("CREATE TABLE facts (id INTEGER, src TEXT, dst TEXT, x REAL, y REAL, large INTEGER)");
const insert = db.prepare("INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?)");
for (const row of ROWS) insert.run(...row);
db.exec("CREATE TABLE moves (id INTEGER, from_shop TEXT, to_shop TEXT, items INTEGER)");
const move = db.prepare("INSERT INTO moves VALUES (?, ?, ?, ?)");
for (const { id, from, to, items } of MOVES) move.run(id, from, to, items);

const question = (stage: StructuredQuery["stages"][number], table = "facts"): StructuredQuery =>
  ({
    type: "structured",
    version: 1,
    datasourceId: "0193a000-0000-7000-8000-000000000001",
    source: { type: "table", schema: null, table },
    stages: [stage],
  }) as StructuredQuery;

const by = (name: string): NamedExpr => ({ name, expr: col(name) });
const bin = (name: string, width: number): NamedExpr => ({
  name: `${name}_bin`,
  expr: call("bin", [col(name)], { width, origin: 0 }),
});
const COUNT: NamedExpr = { name: "n", expr: call("count", []) };
const COUNT_OF_FIRST: NamedExpr = {
  name: "n",
  expr: call("count-if", [call("=", [col("id"), lit(1)])]),
};

/** A question's answer, whole numbers past a double's as the digits a connector gives them as. */
function run(query: StructuredQuery): ResultSet {
  const options = { reportTimeZone: "UTC", weekStart: 1, maxRows: 10_000 } as const;
  const compiled = compile(resolve(query, metadata), sqlite, options);
  const statement = db.prepare(compiled.request.text);
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  const columns = compiled.columns.map(
    (column): ColumnSpec =>
      column.name.startsWith("large") ? { ...column, encoding: "string" } : column,
  );
  // Whole numbers bound as the connector binds them: else SQLite reckons with doubles.
  const params = compiled.request.params.map((value) =>
    Number.isInteger(value) ? BigInt(value as number) : value,
  );
  const rows = statement.all(...(params as never[])) as unknown as unknown[][];
  return makeResult(
    columns,
    rows.map((row) =>
      row.map((value, index) =>
        typeof value !== "bigint"
          ? (value as string | number | null)
          : columns[index]?.encoding === "string"
            ? String(value)
            : Number(value),
      ),
    ),
  );
}

const registry = createVisualizationRegistry(builtinVisualizations());

/** The ids an item selects when clicked; "nothing" where no drill is offered. */
type Selected = number[] | "nothing";

/** What each item of a drawing selects, in the drawing's order. */
const followed = async (...of: Parameters<typeof clicks>): Promise<Selected[]> =>
  (await clicks(...of)).map(({ selected }) => selected);

/** The items of a drawing, each with what names it and what it selects; and of a thing, its number. */
async function clicks(
  query: StructuredQuery,
  type: string,
  settings: StoredSettings,
): Promise<{ names: unknown[]; selected: Selected; number: number | undefined }[]> {
  const result = run(query);
  const size = { width: 640, height: 360 };
  const { drawing } = await drawVisualization(
    registry,
    result,
    { type, settings },
    { ...size, mode: "static", theme: "light", locale: "en-US", timeZone: "UTC" },
  );
  if (drawing.kind !== "chart") throw new Error("not a chart");
  const [[id, info] = []] = Object.entries(drawing.marks);
  if (id === undefined || info === undefined) throw new Error("no marks");
  const mark = drawing.options.marks?.find(
    (one) => (one as unknown as { spec?: { id?: string } }).spec?.id === id,
  ) as unknown as { nodes?: typeof info.table; spec: { size?: string } } | undefined;
  const { items } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
  return items
    .filter((item) => item.markId === id)
    .map((item) => {
      const positions = Uint32Array.from(item.rows);
      const [first = -1] = positions;
      const thing = item.rowTable === "nodes";
      const names: unknown[] = JSON.parse(item.key ?? "[]").slice(1);
      // A tree's group is told by the levels that lead to it.
      const told = type === "tree" ? info.dimensions.slice(0, names.length) : info.dimensions;
      const target = {
        kind: "item",
        markId: id,
        ...(positions.length === 1 ? { row: first } : {}),
        provenance: {
          condition: null,
          // Rows drawn as one item are told by what they share.
          groups:
            thing || positions.length === 1
              ? []
              : told.map((field) => ({ field, value: info.table.value(field, first) })),
        },
        rows: () => ({ table: thing ? mark?.nodes : info.table, positions }),
      } as unknown as ItemTarget;
      const values = clickedValues({ target } as never, { drawing, result });
      const size = mark?.spec.size;
      return {
        names,
        selected: selectedBy(query, values),
        number: thing && size !== undefined ? mark?.nodes?.numbers(size)[first] : undefined,
      };
    });
}

function selectedBy(query: StructuredQuery, values: ClickedValue[]): Selected {
  const offered = values.length === 0 ? [] : drills(query, values, metadata, { timeZone: "UTC" });
  const drill =
    offered.find((one) => one.kind === "underlying") ??
    offered.find((one) => one.kind === "filter");
  const [opened] = drill ? drillChoices(drill) : [];
  if (opened === undefined) return "nothing";
  const rows = run(opened.query);
  const ids = rows.data[rows.columns.findIndex(({ name }) => name === "id")];
  if (!Array.isArray(ids)) throw new Error("the drill's question shows no id");
  return ids.map(Number).sort((a, b) => a - b);
}

describe("a click on a density's cell", () => {
  it("selects the rows its digits put in it, or offers no drill", async () => {
    const selected = await followed(question({}), "density", { x: "large", y: "y" });
    expect(selected).toEqual([[1], [2], [4], [3]]);
  });

  it("selects the rows of the question's own bins of large whole numbers", async () => {
    const bins = question({ breakouts: [bin("large", 1), bin("y", 2)], aggregations: [COUNT] });
    expect((await followed(bins, "density", {})).sort()).toEqual([[1], [2], [3], [4]]);
  });

  it("selects what a count with a condition counts, and not the whole of its bins", async () => {
    const bins = question({
      breakouts: [bin("x", 2), bin("y", 2)],
      aggregations: [COUNT_OF_FIRST],
    });
    for (const shape of ["squares", "contours"]) {
      expect(await followed(bins, "density", { shape })).toEqual([[1], [], []]);
    }
  });

  it("selects the rows of the several groups it adds up, which no axis names", async () => {
    const bins = (stage: Partial<StructuredQuery["stages"][number]>) =>
      question({
        breakouts: [bin("x", 4), bin("y", 5), by("dst")],
        aggregations: [COUNT],
        ...stage,
      });
    const settings = { x: "x_bin", y: "y_bin" };
    expect(await followed(bins({}), "density", settings)).toEqual([[1, 2, 3, 4]]);
    // Of the largest group alone, its rows, and not the others' between the same edges.
    const largest = bins({
      orderBy: [{ by: { type: "output", name: "n" }, direction: "desc" }],
      limit: 1,
    });
    expect(await followed(largest, "density", settings)).toEqual([[1, 2, 4]]);
  });

  it("selects the rows of several of the question's bins, where they are too many to draw each", async () => {
    const thousands = { ...bin("items", 1000), name: "thousands" };
    const bins = question(
      { breakouts: [bin("items", 1), thousands], aggregations: [COUNT] },
      "moves",
    );
    const selected = await followed(bins, "density", { x: "items_bin", y: "thousands" });
    const ids = selected.flatMap((some) => (some === "nothing" ? [] : some));
    // Every move is in one cell, and some cell is of moves of different numbers of items.
    expect(ids.sort((a, b) => a - b)).toEqual(MOVES.map(({ id }) => id));
    const itemsOf = (id: number) => MOVES[id - 1]?.items;
    expect(selected.some((some) => some !== "nothing" && new Set(some.map(itemsOf)).size > 1)).toBe(
      true,
    );
  });

  it("offers none on a hexagon, which no condition on two numbers says", async () => {
    const selected = await followed(question({}), "density", { x: "x", y: "y", shape: "hexagons" });
    expect(new Set(selected)).toEqual(new Set(["nothing"]));
  });
});

describe("a click on a network", () => {
  const links = (count: NamedExpr) =>
    question({ breakouts: [by("src"), by("dst")], aggregations: [count] });

  it("selects the rows of the links drawn, one from a thing to itself among them", async () => {
    // A, B, and C, then the links from A to B and to C, and B's own to itself.
    expect(await followed(links(COUNT), "network", {})).toEqual([
      [1, 2, 3],
      [1, 2, 4],
      [3],
      [1, 2],
      [3],
      [4],
    ]);
  });

  it("selects what a count with a condition counts", async () => {
    expect(await followed(links(COUNT_OF_FIRST), "network", {})).toEqual([[1], [1], [1]]);
  });

  it("selects the rows of a thing's links both ways, and exactly those its number counts", async () => {
    const between = question(
      {
        breakouts: [by("from_shop"), by("to_shop")],
        aggregations: [{ name: "sum_items", expr: call("sum", [col("items")]) }],
      },
      "moves",
    );
    const things = (await clicks(between, "network", {})).filter(({ names }) => names.length === 1);
    const bothWays = things.filter(
      ({ names: [name] }) =>
        MOVES.some(({ from }) => from === name) && MOVES.some(({ to }) => to === name),
    );
    expect(bothWays.map(({ names: [name] }) => name).sort()).toEqual(
      ["Bar", "Budva", "Kotor", "Nikšić", "Podgorica", "Tivat"].sort(),
    );
    expect(things).toHaveLength(10);
    for (const { names, selected, number } of things) {
      const [name] = names;
      const own = MOVES.filter(({ from, to }) => from === name || to === name);
      expect({ name, selected }).toEqual({ name, selected: own.map(({ id }) => id) });
      expect({ name, number }).toEqual({
        name,
        number: own.reduce((sum, { items }) => sum + items, 0),
      });
    }
  });
});

describe("a click on a tree", () => {
  it("selects the rows inside a group, at every level", async () => {
    const pairs = question({ breakouts: [by("src"), by("dst")], aggregations: [COUNT] });
    const selected = await followed(pairs, "tree", { path: ["src", "dst"] });
    // All of them; A with B and C inside it; B with B.
    expect(selected).toEqual([[1, 2, 3, 4], [1, 2, 3], [1, 2], [3], [4], [4]]);
  });

  it("selects what a count with a condition counts, in a group around others too", async () => {
    const pairs = question({ breakouts: [by("src"), by("dst")], aggregations: [COUNT_OF_FIRST] });
    const selected = await followed(pairs, "tree", { path: ["src", "dst"] });
    expect(selected).toEqual([[1], [1], [1], [], [], []]);
  });

  it("selects the groups shown and no others, of a question that shows some", async () => {
    const pairs = question({
      breakouts: [by("src"), by("dst")],
      aggregations: [COUNT],
      orderBy: ["src", "dst"].map((name) => ({
        by: { type: "output" as const, name },
        direction: "asc" as const,
      })),
      limit: 1,
    });
    // Of A, only what went to B is shown, and counted.
    const selected = await followed(pairs, "tree", { path: ["src", "dst"] });
    expect(new Set(selected.map(String))).toEqual(new Set(["1,2"]));
  });
});
