import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type NestedQuestion } from "../src/index.ts";
import { type Engine, openEngines, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";

/**
 * A filter of a later stage on a bin or a time bucket the stage before made
 * is moved into that stage, where it is a range of the stored column. The
 * rows are the same as where it cannot move (the earlier stage given a
 * limit larger than its rows), on every engine; and the engine prunes with
 * it, as DuckDB's plan and ClickHouse's granules show.
 */

const NY = "America/New_York";

const TYPES: Record<EngineId, { id: string; x: string; at: string }> = {
  postgres: { id: "integer", x: "double precision", at: "timestamptz" },
  duckdb: { id: "INTEGER", x: "DOUBLE", at: "TIMESTAMPTZ" },
  sqlite: { id: "INTEGER", x: "REAL", at: "TEXT" },
  clickhouse: { id: "Int32", x: "Float64", at: "DateTime64(3, 'UTC')" },
  redshift: { id: "integer", x: "double precision", at: "timestamptz" },
  mariadb: { id: "int", x: "double", at: "timestamp(3)" },
  mysql: { id: "int", x: "double", at: "timestamp(3)" },
  // A time stored as text, as SQLite stores one: InfluxDB's tables hold one timestamp, `time`.
  influxdb: { id: "Int64", x: "Float64", at: "Utf8" },
};

const ROWS: [number, number | null, string | null][] = [
  [1, 0.6, "2026-03-07T12:00:00.000Z"],
  [2, 0.55, "2026-03-08T06:30:00.000Z"],
  [3, 0.5, "2026-03-08T07:30:00.000Z"],
  [4, 0.7, "2026-03-09T03:00:00.000Z"],
  [5, null, "2026-03-09T05:00:00.000Z"],
  [6, 1.25, null],
  [7, -0.05, "2026-03-10T00:00:00.000Z"],
  [8, 0.6, "2026-03-08T05:00:00.000Z"],
];

function relation(engine: EngineId): RelationInfo {
  const column = (name: string, baseType: ColumnInfo["baseType"]): ColumnInfo => ({
    name,
    displayName: name,
    baseType,
    databaseType: null,
    semanticType: null,
    temporalStorage: baseType === "datetime" ? "instant" : null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: SCHEMAS[engine],
    name: "staged",
    displayName: "Staged",
    columns: [column("id", "integer"), column("x", "float"), column("at", "datetime")],
  };
}

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const types = TYPES[engine.id];
    await engine.create(
      "staged",
      [
        ["id", types.id],
        ["x", types.x],
        ["at", types.at],
      ],
      ROWS,
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

const BIN = call("bin", [col("x")], { width: 0.1 });
const DAY = call("time-bucket", [col("at")], { unit: "day" });
/** More rows than the table has: a limit that keeps every row but stops a filter moving. */
const ALL = 1000;

const settings = { reportTimeZone: NY, sourceTimeZone: NY, weekStart: 1 as const };

function compiled(engine: Engine, stages: Stage[], questions: Record<string, NestedQuestion> = {}) {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table: "staged" },
    stages,
  };
  const resolved = resolve(query, metadataFrom([relation(engine.id)]));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, engine.dialect, { ...settings, questions });
}

async function rowsOf(engine: Engine, stages: Stage[]): Promise<Value[][]> {
  const statement = compiled(engine, stages);
  const rows = tidy(await run(engine, statement.request, statement.decoding, settings));
  // A stage with no sort gives its rows in no particular order: compared as a set.
  return rows.sort((a, b) => {
    const [left, right] = [JSON.stringify(a), JSON.stringify(b)];
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

/** The filters a later stage puts on a bin and a day it reads. */
const FILTERS: [string, Expr][] = [
  ["a bin", call("=", [col("b"), lit(0.6)])],
  ["bins from", call(">=", [col("b"), lit(0.55)])],
  ["bins before", call("<", [col("b"), lit(0.6)])],
  ["not a bin", call("not", [call("=", [col("b"), lit(0.6)])])],
  ["not equal", call("!=", [col("b"), lit(0.5)])],
  ["no bin", call("is-null", [col("b")])],
  ["a day", call("=", [col("d"), lit("2026-03-08T05:00:00Z", "datetime")])],
  ["days after", call(">", [col("d"), lit("2026-03-08T05:00:00Z", "datetime")])],
  ["not a day", call("not", [call("=", [col("d"), lit("2026-03-08T05:00:00Z", "datetime")])])],
];

describe("filters on a bin or a bucket a stage before made", () => {
  it("give the rows they give where they cannot move, grouped or not", async () => {
    for (const engine of engines) {
      for (const [label, filter] of FILTERS) {
        const grouped = (limit?: number): Stage[] => [
          {
            breakouts: [
              { name: "b", expr: BIN },
              { name: "d", expr: DAY },
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
            ...(limit === undefined ? {} : { limit }),
          },
          { filters: [filter], orderBy: [{ by: col("count"), direction: "desc" }] },
        ];
        const rows = (limit?: number): Stage[] => [
          {
            custom: [
              { name: "b", expr: BIN },
              { name: "d", expr: DAY },
            ],
            fields: [col("id"), { type: "custom", name: "b" }, { type: "custom", name: "d" }],
            ...(limit === undefined ? {} : { limit }),
          },
          { filters: [filter], fields: [col("id")] },
        ];
        for (const [shape, stages] of [
          ["grouped", grouped],
          ["rows", rows],
        ] as const) {
          const context = { engine: engine.name, label, shape };
          const moved = await rowsOf(engine, stages());
          const kept = await rowsOf(engine, stages(ALL));
          expect({ ...context, moved }).toEqual({ ...context, moved: kept });
          expect({ ...context, some: kept.length > 0 }).toEqual({ ...context, some: true });
        }
      }
    }
  });

  it("move into the earlier stage only where that gives the same rows", () => {
    const duckdb = engines.find((engine) => engine.id === "duckdb");
    if (duckdb === undefined) return;
    const filter = call("=", [col("b"), lit(0.6)]);
    const first = (limit?: number): Stage => ({
      breakouts: [{ name: "b", expr: BIN }],
      aggregations: [{ name: "count", expr: call("count", []) }],
      ...(limit === undefined ? {} : { limit }),
    });
    // Moved: the first select compares x with the bin's edges, and the outer one has no filter.
    const range =
      /WHERE \(\(t\d+\."x" >= CAST\(\$\d+ AS DOUBLE\) AND t\d+\."x" < CAST\('Infinity' AS DOUBLE\)\) AND \(t\d+\."x" < CAST\(\$\d+ AS DOUBLE\) AND/;
    const outermost = (text: string) => text.split(/\) AS t\d+\n/).at(-1) ?? "";
    const moved = compiled(duckdb, [first(), { filters: [filter] }]).request.text;
    expect(moved).toMatch(range);
    expect(outermost(moved)).not.toMatch(/WHERE/);
    // Not past a limit, nor a filter reading two columns, nor a summary.
    for (const stages of [
      [first(5), { filters: [filter] }],
      [first(), { filters: [call("or", [filter, call("=", [col("count"), lit(1)])])] }],
      [first(), { filters: [call("=", [col("count"), lit(1)])] }],
    ] as Stage[][]) {
      const text = compiled(duckdb, stages).request.text;
      expect(text).not.toMatch(range);
      expect(outermost(text)).toMatch(/WHERE/);
    }
  });

  it("move into the saved question a stage reads, and through its stages", async () => {
    for (const engine of engines) {
      const metadata = metadataFrom([relation(engine.id)]);
      const question = (limit?: number) => {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: SCHEMAS[engine.id], table: "staged" },
          stages: [
            {
              breakouts: [{ name: "b", expr: BIN }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
            { fields: [col("b"), col("count")], ...(limit === undefined ? {} : { limit }) },
          ],
        };
        return resolve(query, metadata);
      };
      const outer = (limit?: number) => {
        const nested = question(limit);
        const columns = nested.stages.at(-1)?.outputs.map((output) => output.column) ?? [];
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "question", questionId: "q" },
            stages: [{ filters: [call("=", [col("b"), lit(0.6)])] }],
          } as unknown as StructuredQuery,
          metadataFrom([relation(engine.id)], { q: { name: "Bins", columns } }),
        );
        expect(resolved.diagnostics).toEqual([]);
        return compile(resolved, engine.dialect, {
          ...settings,
          questions: { q: { type: "structured", resolved: nested } },
        });
      };
      const moved = outer();
      const kept = outer(ALL);
      const rows = async (statement: ReturnType<typeof outer>) =>
        tidy(await run(engine, statement.request, statement.decoding, settings));
      expect({ engine: engine.name, rows: await rows(moved) }).toEqual({
        engine: engine.name,
        rows: [[0.6, 2]],
      });
      expect({ engine: engine.name, rows: await rows(kept) }).toEqual({
        engine: engine.name,
        rows: [[0.6, 2]],
      });
      // Through both of the question's stages into the one that bins, the table's.
      if (engine.id === "duckdb") {
        expect(moved.request.text).toMatch(
          /FROM "main"\."staged" AS t\d+\nWHERE \(\(t\d+\."x" >= CAST\(\$\d+ AS DOUBLE\) AND t\d+\."x" < CAST\('Infinity' AS DOUBLE\)\) AND \(t\d+\."x" < CAST\(\$\d+ AS DOUBLE\) AND/,
        );
        expect(kept.request.text).not.toMatch(/"x" >= /);
      }
    }
  });

  it("stay where a right or full join would bring back rows the filter removes", async () => {
    for (const engine of engines) {
      if (!engine.dialect.joinStrategies.has("right")) continue;
      const stages = (limit?: number): Stage[] => [
        {
          breakouts: [{ name: "b", expr: BIN }],
          aggregations: [{ name: "count", expr: call("count", []) }],
          ...(limit === undefined ? {} : { limit }),
        },
        {
          joins: [
            {
              alias: "other",
              strategy: "right",
              source: { type: "table", schema: SCHEMAS[engine.id], table: "staged" },
              on: call("=", [col("b"), col("x", { join: "other" })]),
            },
          ],
          filters: [call("not", [call("=", [col("b"), lit(0.6)])])],
          fields: [col("b"), col("id", { join: "other" })],
        },
      ];
      const moved = await rowsOf(engine, stages());
      const kept = await rowsOf(engine, stages(ALL));
      expect({ engine: engine.name, moved }).toEqual({ engine: engine.name, moved: kept });
    }
  });
});

describe("filters moved into the stage before prune", () => {
  it("DuckDB scans with the range on the stored column", async () => {
    const duckdb = engines.find((engine) => engine.id === "duckdb");
    if (duckdb === undefined) return;
    for (const filter of [
      call("=", [col("b"), lit(0.6)]),
      call("=", [col("d"), lit("2026-03-08T05:00:00Z", "datetime")]),
    ]) {
      const statement = compiled(duckdb, [
        {
          breakouts: [
            { name: "b", expr: BIN },
            { name: "d", expr: DAY },
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
        { filters: [filter] },
      ]);
      const plan = (await duckdb.raw(`EXPLAIN ${statement.request.text}`, statement.request.params))
        .map((row) => String(row[1]))
        .join("\n");
      expect(plan).toMatch(/Filters:[\s\S]*\b(x|at)\s*>=/);
    }
  });

  it("ClickHouse reads only the granules a bin or a bucket past the first stage needs", async (context) => {
    const clickhouse = engines.find((engine) => engine.id === "clickhouse");
    if (clickhouse === undefined) {
      context.skip();
      return;
    }
    const schema = SCHEMAS.clickhouse as string;
    // 200,000 rows, a tenth and a minute apart: one table sorted by the number, one by the time.
    for (const [table, key] of [
      ["by_x", "x"],
      ["by_at", "at"],
    ]) {
      await clickhouse.raw(
        `CREATE TABLE \`${schema}\`.\`${table}\` (\`id\` Int32, \`x\` Float64, \`at\` DateTime64(3, 'UTC'))
         ENGINE = MergeTree ORDER BY \`${key}\` SETTINGS index_granularity = 1024`,
        [],
      );
      await clickhouse.raw(
        `INSERT INTO \`${schema}\`.\`${table}\` SELECT number, number / 10, toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + number * 60 FROM numbers(200000)`,
        [],
      );
    }
    const metadata = metadataFrom([
      { ...relation("clickhouse"), name: "by_x" },
      { ...relation("clickhouse"), name: "by_at" },
    ]);
    const day = Date.parse("2026-01-15T05:00:00Z");
    for (const [label, table, breakout, filter, expected, granules] of [
      [
        "a bin",
        "by_x",
        call("bin", [col("x")], { width: 10 }),
        call("=", [col("b"), lit(500)]),
        [[500, 100]],
        [1, 2],
      ],
      [
        "a day",
        "by_at",
        call("time-bucket", [col("at")], { unit: "day" }),
        call("=", [col("b"), lit(new Date(day).toISOString(), "datetime")]),
        [[day, 1440]],
        [2, 3, 4],
      ],
    ] as const) {
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema, table },
        stages: [
          {
            breakouts: [{ name: "b", expr: breakout }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
          { filters: [filter] },
        ],
      };
      const statement = compile(resolve(query, metadata), clickhouse.dialect, settings);
      const rows = await run(clickhouse, statement.request, statement.decoding, settings);
      expect({ label, rows }).toEqual({ label, rows: expected });
      const plan = (
        await clickhouse.raw(
          `EXPLAIN indexes = 1 ${statement.request.text}`,
          statement.request.params,
        )
      )
        .map((row) => String(row[0]))
        .join("\n");
      const read = /Parts: \d+ \| Granules: (\d+)/.exec(plan);
      // Of 196 granules of 1,024 rows: about the ones the bin's or day's rows are in.
      expect({ label, granules: Number(read?.[1]) }).toEqual({
        label,
        granules: expect.toBeOneOf([...granules]),
      });
    }
  });
});
