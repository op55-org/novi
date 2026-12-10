import type {
  ColumnInfo,
  Expr,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type NestedQuestion, type SqlParam } from "../src/index.ts";
import { type Engine, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";

/**
 * Doubles a data source stores that are infinite or not a number are
 * missing to Novi, on every path a column is read (a table's, a
 * hand-written question's, a saved question's): found by "is missing",
 * left out of comparisons, grouped with the missing. A filter on such a column against a constant still compares the
 * column as stored, so the engine can prune by it. The oracle is the
 * stored values with the non-finite ones made missing. An aggregate is the
 * engine's own over the column as stored, made missing once for each group
 * where it is not finite: it is missing, or the answer over the finite
 * values, and a count may count the values that are not finite.
 */

const STORED: (number | null)[] = [
  1,
  -2.5,
  0,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  null,
  1e308,
  3,
  -1e-310,
];

/** Each row's value as Novi reads it. */
const READ = STORED.map((value) => (value !== null && Number.isFinite(value) ? value : null));

const TYPES: Record<EngineId, { id: string; x: string }> = {
  postgres: { id: "integer", x: "double precision" },
  duckdb: { id: "INTEGER", x: "DOUBLE" },
  sqlite: { id: "INTEGER", x: "REAL" },
  clickhouse: { id: "Int32", x: "Float64" },
  redshift: { id: "integer", x: "double precision" },
  mariadb: { id: "int", x: "double" },
  mysql: { id: "int", x: "double" },
  influxdb: { id: "Int64", x: "Float64" },
};

function relation(engine: EngineId): RelationInfo {
  const column = (name: "id" | "x"): ColumnInfo => ({
    name,
    displayName: name,
    baseType: name === "id" ? "integer" : "float",
    databaseType: TYPES[engine][name],
    semanticType: null,
    temporalStorage: null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: SCHEMAS[engine],
    name: "stored",
    displayName: "Stored",
    columns: [column("id"), column("x")],
  };
}

/** The question's columns as a driver describes them. */
const described = (engine: EngineId): QueryColumn[] =>
  (["id", "x"] as const).map((name) => ({
    name,
    displayName: name,
    baseType: name === "id" ? "integer" : "float",
    kind: "raw",
    role: "dimension",
    databaseType: TYPES[engine][name],
  }));

/**
 * MySQL and MariaDB hold neither an infinity nor not a number in a
 * `DOUBLE`, and InfluxDB's line protocol writes neither into a field:
 * nothing stored there reads as missing.
 */
const FINITE_ONLY: ReadonlySet<EngineId> = new Set(["mariadb", "mysql", "influxdb"]);

let engines: Engine[] = [];
beforeAll(async () => {
  const opened = await openEngines();
  for (const engine of opened) if (FINITE_ONLY.has(engine.id)) await engine.close();
  engines = opened.filter((engine) => !FINITE_ONLY.has(engine.id));
  for (const engine of engines) {
    await engine.create(
      "stored",
      [
        ["id", TYPES[engine.id].id],
        ["x", TYPES[engine.id].x],
      ],
      STORED.map((value, index): SqlParam[] => [index + 1, value]),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

type Path = "table" | "hand-written question" | "saved question";
const PATHS: Path[] = ["table", "hand-written question", "saved question"];

/** A query on the stored doubles, read along `path`. */
async function rowsOf(engine: Engine, path: Path, stage: Stage): Promise<Value[][]> {
  const schema = SCHEMAS[engine.id];
  const table = { type: "table" as const, schema, table: "stored" };
  const base = { type: "structured" as const, version: 1 as const, datasourceId: DATASOURCE };
  const metadata = metadataFrom([relation(engine.id)], {
    n: { name: "N", columns: described(engine.id) },
    s: { name: "S", columns: described(engine.id) },
  });
  const questions: Record<string, NestedQuestion> = {
    n: {
      type: "native",
      query: {
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: DATASOURCE,
        text: `select id, x from ${schema === null ? "" : `"${schema}".`}"stored"`,
        tags: [],
      },
      values: {},
    },
    s: {
      type: "structured",
      resolved: resolve(
        { ...base, source: table, stages: [{ fields: [col("id"), col("x")] }] },
        metadataFrom([relation(engine.id)]),
      ),
    },
  };
  const source: StructuredQuery["source"] =
    path === "table"
      ? table
      : { type: "question", questionId: path === "saved question" ? "s" : "n" };
  const query: StructuredQuery = { ...base, source, stages: [stage] };
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
  const compiled = compile(resolved, engine.dialect, { ...settings, questions });
  return run(engine, compiled.request, compiled.decoding, settings);
}

const x = col("x");
/** Filters, and which values each keeps by the rules (R5: a negation keeps the missing). */
const FILTERS: [string, Expr, (value: number | null) => boolean][] = [
  ["above zero", call(">", [x, lit(0)]), (v) => v !== null && v > 0],
  ["below zero", call("<", [x, lit(0)]), (v) => v !== null && v < 0],
  ["at least one", call(">=", [x, lit(1)]), (v) => v !== null && v >= 1],
  ["at most one", call("<=", [x, lit(1)]), (v) => v !== null && v <= 1],
  ["one", call("=", [x, lit(1)]), (v) => v === 1],
  ["not one", call("!=", [x, lit(1)]), (v) => v !== 1],
  ["one of", call("in", [x, lit(1), lit(0)]), (v) => v === 1 || v === 0],
  ["not above zero", call("not", [call(">", [x, lit(0)])]), (v) => !(v !== null && v > 0)],
  ["missing", call("is-null", [x]), (v) => v === null],
];

const present = READ.filter((value): value is number => value !== null);

describe("doubles stored infinite or not a number", () => {
  it("are missing on every path a column is read, filtered and summarized as missing", async () => {
    for (const engine of engines) {
      for (const path of PATHS) {
        const context = { engine: engine.name, path };
        for (const [label, filter, keeps] of FILTERS) {
          const rows = await rowsOf(engine, path, {
            filters: [filter],
            fields: [col("id")],
            orderBy: [{ by: col("id"), direction: "asc" }],
          });
          const want = READ.flatMap((value, index) => (keeps(value) ? [index + 1] : []));
          expect({ ...context, label, ids: rows.map((row) => Number(row[0])) }).toEqual({
            ...context,
            label,
            ids: want,
          });
        }
        const [summary] = await rowsOf(engine, path, {
          aggregations: [
            { name: "count", expr: call("count", [x]) },
            { name: "distinct", expr: call("count-distinct", [x]) },
            { name: "min", expr: call("min", [x]) },
            { name: "max", expr: call("max", [x]) },
            { name: "sum", expr: call("sum", [call("/", [x, lit(1e10)])]) },
          ],
        });
        // Each aggregate is missing, or the answer over the finite values; a
        // count may count the values that are not finite (the engine's own).
        const [count, distinct, min, max, sum] = (summary ?? []).map((value) =>
          value === null ? null : Number(value),
        );
        const stored = STORED.filter((value) => value !== null).length;
        const finiteSum = present.reduce((total, value) => total + value / 1e10, 0);
        expect({
          ...context,
          count: count != null && count >= present.length && count <= stored,
          distinct: distinct != null && distinct >= new Set(present).size && distinct <= stored,
          min: min == null || min === Math.min(...present),
          max: max == null || max === Math.max(...present),
          sum: sum == null || Math.abs(sum - finiteSum) <= Math.abs(finiteSum) * 1e-12,
        }).toEqual({ ...context, count: true, distinct: true, min: true, max: true, sum: true });
        const groups = await rowsOf(engine, path, {
          breakouts: [{ name: "v", expr: x }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        });
        const missing = groups.find((row) => row[0] === null);
        expect({ ...context, groups: groups.length, missing: Number(missing?.[1]) }).toEqual({
          ...context,
          groups: new Set(READ).size,
          missing: READ.filter((value) => value === null).length,
        });
      }
    }
  }, 300_000);

  it("are left out by a filter that DuckDB pushes into its scan, on the column as stored", async () => {
    const duckdb = engines.find((engine) => engine.id === "duckdb") as Engine;
    const metadata = metadataFrom([relation("duckdb")]);
    for (const [label, filter] of FILTERS.slice(0, 4)) {
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: SCHEMAS.duckdb, table: "stored" },
        stages: [{ filters: [filter], fields: [col("id")] }],
      };
      const compiled = compile(resolve(query, metadata), duckdb.dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      });
      const plan = (await duckdb.raw(`EXPLAIN ${compiled.request.text}`, compiled.request.params))
        .map((row) => String(row[1]))
        .join("\n");
      // The scan lists the comparison and the bound beside it, on the bare column.
      expect({ label, plan }).toEqual({
        label,
        plan: expect.stringMatching(
          /Filters: \(x [<>]=? -?[\d.]+\) AND \(x [<>] -?1e1000\)|Filters: \(x [<>] -?1e1000\) AND \(x [<>]=? -?[\d.]+\)/,
        ),
      });
    }
  });

  it("are left out by a filter that ClickHouse answers from the sort key's granules", async (context) => {
    const clickhouse = engines.find((engine) => engine.id === "clickhouse");
    if (clickhouse === undefined) {
      context.skip();
      return;
    }
    const schema = SCHEMAS.clickhouse as string;
    // 200,000 doubles in order, with infinities and not-a-number among them.
    await clickhouse.raw(
      `CREATE TABLE \`${schema}\`.\`sorted\` (\`id\` UInt64, \`x\` Float64)
       ENGINE = MergeTree ORDER BY \`x\` SETTINGS index_granularity = 1024`,
      [],
    );
    await clickhouse.raw(
      `INSERT INTO \`${schema}\`.\`sorted\` SELECT number, multiIf(number % 1000 = 1, inf, number % 1000 = 2, -inf, number % 1000 = 3, nan, toFloat64(number)) FROM numbers(200000)`,
      [],
    );
    const sorted: RelationInfo = { ...relation("clickhouse"), name: "sorted" };
    const metadata = metadataFrom([sorted]);
    for (const [label, filter, kept] of [
      ["at least 190,000", call(">=", [x, lit(190_000)]), 10_000 - 30],
      ["below 5,000", call("<", [x, lit(5_000)]), 5_000 - 15],
    ] as const) {
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema, table: "sorted" },
        stages: [{ filters: [filter], fields: [col("id")] }],
      };
      const compiled = compile(resolve(query, metadata), clickhouse.dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      });
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
      const rows = await run(clickhouse, compiled.request, compiled.decoding, zones);
      expect({ label, rows: rows.length }).toEqual({ label, rows: kept });
      const plan = (
        await clickhouse.raw(
          `EXPLAIN indexes = 1 ${compiled.request.text}`,
          compiled.request.params,
        )
      )
        .map((row) => String(row[0]))
        .join("\n");
      // The sort key is used, and about the granules of 1,024 rows the range is in, of 195.
      const read = /PrimaryKey[\s\S]*?Granules: (\d+)\/(\d+)/.exec(plan);
      const granules = Number(read?.[1]);
      expect({ label, granules, of: Number(read?.[2]) }).toEqual({
        label,
        granules: expect.toBeOneOf(
          Array.from({ length: 4 }, (_, extra) => Math.ceil(kept / 1024) + extra),
        ),
        of: 195,
      });
    }
  });
});

describe("a join on two stored doubles", () => {
  /** 1,000 keys and 10,000 facts, with an infinity of each sign and not a number in both. */
  const SPECIAL = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];

  it("compares the columns as stored, so an index serves it, and never matches a value that is not finite", async () => {
    for (const engine of engines) {
      const type = TYPES[engine.id].x;
      const schema = SCHEMAS[engine.id];
      await engine.create(
        "dim",
        [["x", type]],
        [...Array.from({ length: 1000 }, (_, n) => [n]), ...SPECIAL.map((value) => [value])],
      );
      await engine.create(
        "facts",
        [["x", type]],
        [
          ...Array.from({ length: 10_000 }, (_, n) => [n % 1000]),
          ...SPECIAL.map((value) => [value]),
        ],
      );
      const qualified = (name: string) => (schema === null ? `"${name}"` : `"${schema}"."${name}"`);
      if (engine.id === "sqlite" || engine.id === "postgres") {
        await engine.raw(`CREATE INDEX dim_x ON ${qualified("dim")} (x)`, []);
        await engine.raw(`CREATE INDEX facts_x ON ${qualified("facts")} (x)`, []);
      }
      if (engine.id === "postgres") await engine.raw(`ANALYZE`, []);
      const only = relation(engine.id).columns.filter((column) => column.name === "x");
      const metadata = metadataFrom(
        ["dim", "facts"].map((name) => ({ ...relation(engine.id), name, columns: only })),
      );
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema, table: "facts" },
        stages: [
          {
            joins: [
              {
                alias: "d",
                source: { type: "table", schema, table: "dim" },
                strategy: "inner",
                on: call("=", [x, { type: "column", name: "x", join: "d" }]),
              },
            ],
            aggregations: [{ name: "n", expr: call("count", []) }],
          },
        ],
      };
      const compiled = compile(resolve(query, metadata), engine.dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      });
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
      const rows = await run(engine, compiled.request, compiled.decoding, zones);
      // Each fact matches its one key; the infinities and not a number match nothing.
      expect({ engine: engine.id, rows }).toEqual({ engine: engine.id, rows: [[10_000]] });
      const { text, params } = compiled.request;
      if (engine.id === "sqlite") {
        const plan = (await engine.raw(`EXPLAIN QUERY PLAN ${text}`, params))
          .map((row) => String(row[3]))
          .join("\n");
        // One side is read through the other's index, by equality.
        expect(plan).toMatch(/SEARCH t\d USING (COVERING )?INDEX \w+ \(x=\?\)/);
      }
      if (engine.id === "postgres") {
        const plan = (await engine.raw(`EXPLAIN ${text}`, params))
          .map((row) => String(row[0]))
          .join("\n");
        // The join's condition is on the bare columns, which an index's order serves.
        expect(plan).toMatch(/Cond: \(t\d\.x = t\d\.x\)/);
      }
    }
  }, 60_000);
});
