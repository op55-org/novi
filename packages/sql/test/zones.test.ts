import type { ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom, parseTime } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, openEngines, run, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, relations, SCHEMAS } from "./fixtures.ts";

/**
 * Wall-clock readings in zones whose changes are not an hour: Troll's two
 * hours, Lord Howe's half hour, and Apia's move across the date line, which
 * skipped December 30th 2011. `packages/core/src/time.ts` is the oracle: a
 * reading means what `parseTime` reads it as (R2).
 */

const NY = "America/New_York";
const TROLL = "Antarctica/Troll";
const LORD_HOWE = "Australia/Lord_Howe";
const APIA = "Pacific/Apia";

/** Readings around each zone's changes; every zone reads every row. */
const WALLS: Record<string, string[]> = {
  [TROLL]: [
    // Clocks go forward two hours at 01:00: 01:00 to 02:59 are skipped.
    "2026-03-29 00:59:59",
    "2026-03-29 01:00:00",
    "2026-03-29 02:00:00",
    "2026-03-29 02:59:59",
    "2026-03-29 03:00:00",
    // Clocks go back two hours at 03:00: 01:00 to 02:59 are shown twice.
    "2026-10-25 00:59:59",
    "2026-10-25 01:00:00",
    "2026-10-25 02:30:00",
    "2026-10-25 02:59:59",
    "2026-10-25 03:00:00",
  ],
  [LORD_HOWE]: [
    // Forward half an hour at 02:00.
    "2026-10-04 01:59:59",
    "2026-10-04 02:00:00",
    "2026-10-04 02:15:00",
    "2026-10-04 02:30:00",
    // Back half an hour at 02:00: 01:30 to 01:59 are shown twice.
    "2026-04-05 01:29:59",
    "2026-04-05 01:30:00",
    "2026-04-05 01:45:00",
    "2026-04-05 02:00:00",
  ],
  [APIA]: [
    // From 23:59:59 on the 29th to midnight on the 31st.
    "2011-12-29 23:59:59",
    "2011-12-30 00:00:00",
    "2011-12-30 12:00:00",
    "2011-12-31 00:00:00",
  ],
  [NY]: [
    "2026-03-08 01:30:00",
    "2026-03-08 02:30:00",
    "2026-03-08 03:15:00",
    "2026-11-01 01:30:00",
  ],
};
const ZONES = Object.keys(WALLS);
const READINGS = Object.values(WALLS).flat();

const iso = (epoch: number) => new Date(epoch).toISOString();
const instant = (epoch: number) => lit(iso(epoch), "datetime");

const TYPES: Record<EngineId, { id: string; wall: string }> = {
  postgres: { id: "integer", wall: "timestamp" },
  duckdb: { id: "INTEGER", wall: "TIMESTAMP" },
  sqlite: { id: "INTEGER", wall: "TEXT" },
  clickhouse: { id: "Int32", wall: "DateTime64(3, 'UTC')" },
  redshift: { id: "integer", wall: "timestamp" },
};

function relation(engine: EngineId, name: string, column: string): RelationInfo {
  const info = (
    name: string,
    baseType: ColumnInfo["baseType"],
    storage: ColumnInfo["temporalStorage"],
  ): ColumnInfo => ({
    name,
    displayName: name,
    baseType,
    databaseType: null,
    semanticType: null,
    temporalStorage: storage,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: SCHEMAS[engine],
    name,
    displayName: name,
    columns: [
      info("id", "integer", null),
      info(column, "datetime", column === "at" ? "instant" : "local"),
    ],
  };
}

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const types = TYPES[engine.id];
    await engine.create(
      "walls",
      [
        ["id", types.id],
        ["wall", types.wall],
      ],
      READINGS.map((wall, index) => [index + 1, wall]),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

/** Each engine's rows of a stage on `table`, with the wall clock on `zone` and the report on `report`. */
async function rowsOn(
  engine: Engine,
  table: "walls" | "moments",
  stage: StructuredQuery["stages"][number],
  zone: string,
  report: string,
): Promise<Value[][]> {
  const metadata = metadataFrom([
    ...relations(engine.id),
    relation(engine.id, "walls", "wall"),
    relation(engine.id, "moments", "at"),
  ]);
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table },
    stages: [stage],
  };
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  const settings = { reportTimeZone: report, sourceTimeZone: zone, weekStart: 1 as const };
  const compiled = compile(resolved, engine.dialect, settings);
  return run(engine, compiled.request, compiled.decoding, settings);
}

/** The same rows from every engine, numbers as numbers. */
async function everywhere(
  table: "walls" | "moments",
  stage: StructuredQuery["stages"][number],
  zone: string,
  report = "UTC",
): Promise<number[][]> {
  const found: { engine: EngineId; rows: number[][] }[] = [];
  for (const engine of engines) {
    const rows = await rowsOn(engine, table, stage, zone, report);
    found.push({ engine: engine.id, rows: rows.map((row) => row.map(Number)) });
  }
  const first = found[0]?.rows ?? [];
  for (const each of found) expect(each).toEqual({ engine: each.engine, rows: first });
  return first;
}

const byId = { fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" as const }] };
const unchanged = (expr: Expr) => call("time-add", [expr, lit(0)], { unit: "minute" });

describe("wall-clock readings in zones whose changes are not an hour (R2)", () => {
  it("read each reading as the instant core reads it", async () => {
    for (const zone of ZONES) {
      // The column as it is, which is sent out as a reading, and as the engine reads it.
      const rows = await everywhere(
        "walls",
        {
          ...byId,
          fields: [col("id"), col("wall")],
          custom: [{ name: "at", expr: unchanged(col("wall")) }],
        },
        zone,
      );
      expect({ zone, rows }).toEqual({
        zone,
        rows: READINGS.map((wall, index) => {
          const at = parseTime(wall, zone) as number;
          return [index + 1, at, at];
        }),
      });
    }
  });

  it("compare readings with instants the same on the stored column and on its value", async () => {
    for (const zone of ZONES) {
      const instants = READINGS.map((wall) => parseTime(wall, zone) as number);
      const constants = [
        ...new Set((WALLS[zone] as string[]).map((wall) => parseTime(wall, zone) as number)),
      ];
      for (const constant of constants) {
        for (const op of ["<", "<=", "=", ">=", ">"] as const) {
          const holds = (at: number) =>
            op === "<"
              ? at < constant
              : op === "<="
                ? at <= constant
                : op === "="
                  ? at === constant
                  : op === ">="
                    ? at >= constant
                    : at > constant;
          const expected = instants.flatMap((at, index) => (holds(at) ? [[index + 1]] : []));
          const context = { zone, op, constant: iso(constant) };
          const stored = await everywhere(
            "walls",
            { ...byId, filters: [call(op, [col("wall"), instant(constant)])] },
            zone,
          );
          const computed = await everywhere(
            "walls",
            { ...byId, filters: [call(op, [unchanged(col("wall")), instant(constant)])] },
            zone,
          );
          expect({ ...context, stored, computed }).toEqual({
            ...context,
            stored: expected,
            computed: expected,
          });
        }
      }
    }
  }, 120_000);
});
