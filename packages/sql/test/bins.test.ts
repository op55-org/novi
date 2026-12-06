import type { BaseType, ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { binEdge, binEdges, binEnd, binStart, call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Bins (`bin`) on every engine, by the one definition of `@novi/core`'s
 * bins: each row is in the bin core puts it in, and the filter for a bin
 * (as a filter on the bin and as the range a click stands for) selects
 * exactly the rows that bin counts. Values are generated from a seed: on
 * edges, beside them, and between, of doubles, decimals, and whole numbers.
 */

const BINNINGS = [
  { width: 0.1, origin: 0 },
  { width: 0.3, origin: 0.05 },
  { width: 0.07, origin: -0.3 },
  { width: 2.5, origin: 0 },
  { width: 1 / 3, origin: 0 },
  { width: 5, origin: 3 },
];

const TYPES: Record<EngineId, Record<"x" | "d" | "i", string>> = {
  postgres: { x: "double precision", d: "numeric(18,6)", i: "bigint" },
  duckdb: { x: "DOUBLE", d: "DECIMAL(18,6)", i: "BIGINT" },
  sqlite: { x: "REAL", d: "REAL", i: "INTEGER" },
  clickhouse: { x: "Float64", d: "Decimal(18, 6)", i: "Int64" },
  redshift: { x: "double precision", d: "numeric(18,6)", i: "bigint" },
  mariadb: { x: "double", d: "decimal(18,6)", i: "bigint" },
  mysql: { x: "double", d: "decimal(18,6)", i: "bigint" },
};
const BASE: Record<"x" | "d" | "i", BaseType> = { x: "float", d: "decimal", i: "integer" };

/** The next double up or down. */
function nextDouble(value: number, direction: 1 | -1): number {
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigInt64(0);
  view.setBigInt64(0, bits + BigInt(value > 0 ? direction : -direction));
  return view.getFloat64(0);
}

/** Rows of a double, a decimal of six places, and a whole number. */
const ROWS: { x: number; d: string; i: number }[] = (() => {
  const random = mulberry32(20261206);
  const rows: { x: number; d: string; i: number }[] = [];
  const decimal = (value: number) => value.toFixed(6);
  for (const binning of BINNINGS) {
    const edges = binEdges(binning);
    for (const k of [-7, -1, 0, 1, 3, 6, 10, 29]) {
      const edge = binEdge(k, edges);
      for (const [x, d] of [
        [edge, decimal(edge)],
        [nextDouble(edge, 1), decimal(edge + 0.000001)],
        [nextDouble(edge, -1), decimal(edge - 0.000001)],
      ] as const) {
        rows.push({ x, d, i: Math.round(edge) + between(random, -1, 1) });
      }
    }
  }
  for (let index = 0; index < 60; index++) {
    const x = (random() - 0.5) * 20;
    rows.push({ x, d: decimal(x), i: between(random, -40, 40) });
  }
  return rows;
})();

function relation(engine: EngineId): RelationInfo {
  const column = (name: "id" | "x" | "d" | "i"): ColumnInfo => ({
    name,
    displayName: name,
    baseType: name === "id" ? "integer" : BASE[name],
    databaseType: name === "id" ? "integer" : TYPES[engine][name],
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
    name: "binned",
    displayName: "Binned",
    columns: [column("id"), column("x"), column("d"), column("i")],
  };
}

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const types = TYPES[engine.id];
    await engine.create(
      "binned",
      [
        ["id", engine.id === "clickhouse" ? "Int32" : "integer"],
        ["x", types.x],
        ["d", types.d],
        ["i", types.i],
      ],
      ROWS.map((row, index) => [
        index + 1,
        row.x,
        engine.id === "sqlite" ? Number(row.d) : row.d,
        row.i,
      ]),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

async function rowsOf(
  engine: Engine,
  stage: StructuredQuery["stages"][number],
): Promise<Value[][]> {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table: "binned" },
    stages: [stage],
  };
  const resolved = resolve(query, metadataFrom([relation(engine.id)]));
  expect(resolved.diagnostics).toEqual([]);
  const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
  const compiled = compile(resolved, engine.dialect, settings);
  return run(engine, compiled.request, compiled.decoding, settings);
}

const value = (row: { x: number; d: string; i: number }, name: "x" | "d" | "i"): number =>
  name === "d" ? Number(row.d) : row[name];

describe("bins on every engine", () => {
  it("put each row in the bin core puts it in, and a bin's filter selects its rows", async () => {
    for (const engine of engines) {
      for (const binning of BINNINGS) {
        for (const name of ["x", "d", "i"] as const) {
          const bin = call("bin", [col(name)], binning);
          const context = { engine: engine.id, ...binning, column: name };
          // The bin of every row, as the engine groups it.
          const labels = (
            await rowsOf(engine, {
              custom: [{ name: "b", expr: bin }],
              fields: [col("id"), { type: "custom", name: "b" }],
              orderBy: [{ by: col("id"), direction: "asc" }],
            })
          ).map((row) => Number(row[1]));
          const expected = ROWS.map((row) => binStart(value(row, name), binning));
          expect({ ...context, labels }).toEqual({ ...context, labels: expected });
          // The filter of the bins rows on and beside an edge are in.
          const starts = [...new Set(expected.slice(0, 3 * 8 * BINNINGS.length))];
          for (const start of starts) {
            const counted = ROWS.flatMap((_, index) =>
              labels[index] === start ? [index + 1] : [],
            );
            const ids = async (filter: Expr) =>
              (
                await rowsOf(engine, {
                  filters: [filter],
                  fields: [col("id")],
                  orderBy: [{ by: col("id"), direction: "asc" }],
                })
              ).map((row) => Number(row[0]));
            const end = binEnd(start, binning);
            const each = { ...context, start };
            expect({ ...each, rows: await ids(call("=", [bin, lit(start)])) }).toEqual({
              ...each,
              rows: counted,
            });
            // As a drill from a click on the bin writes it (`@novi/query`): the range of
            // the column from the bin's start to its end, as the chart gives them (`binEnd`).
            const clicked = call("and", [
              call(">=", [col(name), lit(start)]),
              call("<", [col(name), lit(end)]),
            ]);
            expect({ ...each, clicked: await ids(clicked) }).toEqual({ ...each, clicked: counted });
          }
        }
      }
    }
  }, 300_000);

  it("count every row once, grouped", async () => {
    const random = mulberry32(7);
    for (const engine of engines) {
      const binning = pick(random, BINNINGS);
      const rows = await rowsOf(engine, {
        breakouts: [{ name: "b", expr: call("bin", [col("x")], binning) }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      });
      const total = rows.reduce((sum, row) => sum + Number(row[1]), 0);
      expect({ engine: engine.id, total }).toEqual({ engine: engine.id, total: ROWS.length });
    }
  });
});
