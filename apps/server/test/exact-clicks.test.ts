import { DatabaseSync } from "node:sqlite";
import {
  type BaseType,
  call,
  col,
  lit,
  metadataFrom,
  type NamedExpr,
  type ResultSet,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
} from "@novi/core";
import { drills, resolve } from "@novi/query";
import { compile, sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  clickedValues,
  createVisualizationRegistry,
  drawVisualization,
  type StoredSettings,
} from "@novi/viz";
import { type ColumnSpec, makeResult } from "@novi/viz/fixtures";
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

const metadata = metadataFrom([
  {
    schema: null,
    name: "facts",
    displayName: "Facts",
    columns: COLUMNS.map(([name, baseType]) => ({
      name,
      displayName: name,
      baseType,
      databaseType: null,
      semanticType: name === "id" ? "key" : null,
      temporalStorage: null,
      primaryKey: name === "id",
      foreignKey: null,
      visibility: "visible",
      display: null,
      fingerprint: null,
    })),
  },
]);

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

const question = (stage: StructuredQuery["stages"][number]): StructuredQuery =>
  ({
    type: "structured",
    version: 1,
    datasourceId: "0193a000-0000-7000-8000-000000000001",
    source: { type: "table", schema: null, table: "facts" },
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

/** The ids each item of a drawing selects when clicked, in the drawing's order; "nothing" where no drill is offered. */
async function followed(
  query: StructuredQuery,
  type: string,
  settings: StoredSettings,
): Promise<(number[] | "nothing")[]> {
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
  ) as unknown as { nodes?: typeof info.table } | undefined;
  const { items } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
  return items
    .filter((item) => item.markId === id)
    .map((item) => {
      const positions = Uint32Array.from(item.rows);
      const [first = -1] = positions;
      const thing = item.rowTable === "nodes";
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
              : info.dimensions.map((field) => ({ field, value: info.table.value(field, first) })),
        },
        rows: () => ({ table: thing ? mark?.nodes : info.table, positions }),
      } as unknown as ItemTarget;
      const values = clickedValues({ target } as never, { drawing, result });
      const offered =
        values.length === 0 ? [] : drills(query, values, metadata, { timeZone: "UTC" });
      const drill =
        offered.find((one) => one.kind === "underlying") ??
        offered.find((one) => one.kind === "filter");
      if (drill?.query === undefined) return "nothing";
      const rows = run(drill.query);
      const ids = rows.data[rows.columns.findIndex(({ name }) => name === "id")];
      if (!Array.isArray(ids)) throw new Error("the drill's question shows no id");
      return ids.map(Number).sort((a, b) => a - b);
    });
}

describe("a click on a density's cell", () => {
  it("selects the rows its digits put in it, or offers no drill", async () => {
    const clicks = await followed(question({}), "density", { x: "large", y: "y" });
    expect(clicks).toEqual([[1], [2], [4], [3]]);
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

  it("offers no drill where it adds up several groups, which no axis names", async () => {
    const bins = question({
      breakouts: [bin("x", 4), bin("y", 5), by("dst")],
      aggregations: [COUNT],
    });
    expect(await followed(bins, "density", { x: "x_bin", y: "y_bin" })).toEqual(["nothing"]);
  });

  it("offers none on a hexagon, which no condition on two numbers says", async () => {
    const clicks = await followed(question({}), "density", { x: "x", y: "y", shape: "hexagons" });
    expect(new Set(clicks)).toEqual(new Set(["nothing"]));
  });
});

describe("a click on a network", () => {
  const links = (count: NamedExpr) =>
    question({ breakouts: [by("src"), by("dst")], aggregations: [count] });

  it("selects the rows of the links drawn, and none of a loop left out", async () => {
    // A, B, and C, then the links from A to B and to C: B's own to itself is not drawn.
    expect(await followed(links(COUNT), "network", {})).toEqual([
      [1, 2, 3],
      [1, 2],
      [3],
      [1, 2],
      [3],
    ]);
  });

  it("selects what a count with a condition counts", async () => {
    expect(await followed(links(COUNT_OF_FIRST), "network", {})).toEqual([[1], [1], [1]]);
  });
});

describe("a click on a tree", () => {
  it("selects the rows inside a group, at every level", async () => {
    const pairs = question({ breakouts: [by("src"), by("dst")], aggregations: [COUNT] });
    const clicks = await followed(pairs, "tree", { path: ["src", "dst"] });
    // All of them, which no filter says; A with B and C inside it; B with B.
    expect(clicks).toEqual(["nothing", [1, 2, 3], [1, 2], [3], [4], [4]]);
  });
});
