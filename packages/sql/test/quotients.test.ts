import type { ColumnInfo, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";

/**
 * R6: a quotient is a double on every engine, computed alike: each operand
 * is first rounded to a double, then divided. Past 2^53 an operand of more
 * than 15 digits may be rounded on the way, so the answer can be some units
 * in its last place from the exact quotient, the same on every engine:
 * 9007199254740993 ÷ 3 is 3002399751580330.5, where the exact quotient,
 * 3002399751580331, is a double itself.
 */

/**
 * A decimal and a whole-number column type of each engine. InfluxDB stores
 * no decimals: its quotients are of whole numbers only.
 */
const TYPES: Record<EngineId, { decimal: string | null; whole: string }> = {
  sqlite: { decimal: "DECIMAL(19,0)", whole: "INTEGER" },
  duckdb: { decimal: "DECIMAL(19,0)", whole: "BIGINT" },
  postgres: { decimal: "numeric(19,0)", whole: "bigint" },
  redshift: { decimal: "numeric(19,0)", whole: "bigint" },
  clickhouse: { decimal: "Decimal(19, 0)", whole: "Int64" },
  mariadb: { decimal: "decimal(19,0)", whole: "bigint" },
  mysql: { decimal: "decimal(19,0)", whole: "bigint" },
  influxdb: { decimal: null, whole: "Int64" },
};

const DIVIDENDS = [
  ...Array.from({ length: 7 }, (_, k) => 9007199254740990n + BigInt(k)),
  1234567890123456789n,
  999999999999999999n,
];
const DIVISORS = [3n, 7n, 9007199254740993n];

/** An identifier's column type: ClickHouse's 32 bits, InfluxDB's 64. */
const idType = (engine: EngineId): string =>
  engine === "clickhouse" ? "Int32" : engine === "influxdb" ? "Int64" : "integer";

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const { decimal, whole } = TYPES[engine.id];
    const rows: SqlParam[][] = [];
    let id = 0;
    for (const x of DIVIDENDS) {
      for (const y of DIVISORS) rows.push([++id, String(x), String(y), String(x), String(y)]);
    }
    await engine.create(
      "quotients",
      [
        ["id", idType(engine.id)],
        ["dx", decimal ?? whole],
        ["dy", decimal ?? whole],
        ["wx", whole],
        ["wy", whole],
      ],
      rows,
    );
  }
}, 300_000);
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

function relation(engine: EngineId): RelationInfo {
  const column = (name: string, baseType: ColumnInfo["baseType"], databaseType: string) => ({
    name,
    displayName: name,
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage: null,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible" as const,
    display: null,
    fingerprint: null,
  });
  const { decimal, whole } = TYPES[engine];
  return {
    schema: SCHEMAS[engine],
    name: "quotients",
    displayName: "Quotients",
    columns: [
      column("id", "integer", idType(engine)),
      column("dx", decimal === null ? "integer" : "decimal", decimal ?? whole),
      column("dy", decimal === null ? "integer" : "decimal", decimal ?? whole),
      column("wx", "integer", whole),
      column("wy", "integer", whole),
    ],
  };
}

describe("a quotient of numbers past 15 digits", () => {
  it("is each operand rounded to a double, then divided, the same on every engine", async () => {
    const want = DIVIDENDS.flatMap((x) => DIVISORS.map((y) => Number(x) / Number(y)));
    for (const engine of engines) {
      for (const [x, y] of [
        ["dx", "dy"],
        ["wx", "wy"],
      ] as const) {
        if (x === "dx" && TYPES[engine.id].decimal === null) continue;
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: SCHEMAS[engine.id], table: "quotients" },
          stages: [
            {
              custom: [{ name: "q", expr: call("/", [col(x), col(y)]) }],
              fields: [{ type: "custom", name: "q" }],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const resolved = resolve(query, metadataFrom([relation(engine.id)]));
        expect(resolved.diagnostics).toEqual([]);
        const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
        const compiled = compile(resolved, engine.dialect, settings);
        const rows = await run(engine, compiled.request, compiled.decoding, settings);
        expect({ engine: engine.id, columns: x, got: rows.map((row) => row[0]) }).toEqual({
          engine: engine.id,
          columns: x,
          got: want,
        });
      }
    }
    // The case the rule is stated by: the exact quotient is a double, and not the answer.
    expect(Number(9007199254740993n) / 3).toBe(3002399751580330.5);
    expect(Number(9007199254740993n / 3n)).toBe(3002399751580331);
  }, 300_000);
});
