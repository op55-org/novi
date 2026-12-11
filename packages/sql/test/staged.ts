import type { ColumnInfo, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, type NestedQuestion, type SqlParam } from "../src/index.ts";
import type { Engine } from "./engines.ts";
import { DATASOURCE, type EngineId, schemaOf } from "./fixtures.ts";

/**
 * `staged`: a number and an instant a row, which a first stage bins and
 * buckets and a later one filters, for the tests of filters moved into the
 * stage before (`stages.test.ts`) and of the engines' plans for them.
 */

/** The source's and the report's zone. */
export const NY = "America/New_York";

/** The rows of `staged`: an id, a number, and an instant. */
export const ROWS: [number, number | null, string | null][] = [
  [1, 0.6, "2026-03-07T12:00:00.000Z"],
  [2, 0.55, "2026-03-08T06:30:00.000Z"],
  [3, 0.5, "2026-03-08T07:30:00.000Z"],
  [4, 0.7, "2026-03-09T03:00:00.000Z"],
  [5, null, "2026-03-09T05:00:00.000Z"],
  [6, 1.25, null],
  [7, -0.05, "2026-03-10T00:00:00.000Z"],
  [8, 0.6, "2026-03-08T05:00:00.000Z"],
];

/** `staged` as its engine describes it. */
export function relation(engine: EngineId): RelationInfo {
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
    schema: schemaOf(engine),
    name: "staged",
    displayName: "Staged",
    columns: [column("id", "integer"), column("x", "float"), column("at", "datetime")],
  };
}

/** Makes `staged` in an engine, in the engine's own types. */
export async function createStaged(engine: Engine): Promise<void> {
  const types = engine.descriptor.types;
  await engine.create(
    "staged",
    [
      ["id", types.integer],
      ["x", types.double],
      ["at", types.instant],
    ],
    ROWS as SqlParam[][],
  );
}

/** Bins of a tenth. */
export const BIN = call("bin", [col("x")], { width: 0.1 });
/** The day, in New York. */
export const DAY = call("time-bucket", [col("at")], { unit: "day" });
/** More rows than the table has: a limit that keeps every row but stops a filter moving. */
export const ALL = 1000;

/** Reported and stored in New York, weeks from Monday. */
export const settings = { reportTimeZone: NY, sourceTimeZone: NY, weekStart: 1 as const };

/** A question on `staged` of these stages, compiled for an engine. */
export function compiled(
  engine: Pick<Engine, "id" | "dialect">,
  stages: Stage[],
  questions: Record<string, NestedQuestion> = {},
) {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: schemaOf(engine.id), table: "staged" },
    stages,
  };
  const resolved = resolve(query, metadataFrom([relation(engine.id)]));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, engine.dialect, { ...settings, questions });
}
