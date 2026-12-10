import type { ColumnInfo, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, openEngines, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, INTEGER, SCHEMAS, TEXT } from "./fixtures.ts";

/**
 * A complete order wherever a limit cuts rows or rows leave the statement:
 * rows that tie on what the person sorted by are told apart by the
 * groupings, the table's key, or every column, missing values last. Rows
 * are written in the reverse of that order, so an engine that returns them
 * as it found them, or as it hashed them, picks other rows; each question
 * runs twice on every engine.
 */

const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  primaryKey = false,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType: null,
  semanticType: null,
  temporalStorage: null,
  primaryKey,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

/** `keyed`: rows told apart by `id`. `loose`: no key, and rows that differ only in `w`. */
const relationsFor = (engine: EngineId): RelationInfo[] => [
  {
    schema: SCHEMAS[engine],
    name: "keyed",
    displayName: "Keyed",
    columns: [column("id", "integer", true), column("status", "string"), column("v", "integer")],
  },
  {
    schema: SCHEMAS[engine],
    name: "loose",
    displayName: "Loose",
    columns: [column("v", "integer"), column("w", "string")],
  },
];

// Statuses z, m, and a once each, b five times: the least frequent tie three ways.
const KEYED: [number, string, number][] = [
  [10, "z", 1],
  [9, "m", 1],
  [8, "b", 1],
  [7, "b", 1],
  [6, "a", 1],
  [5, "b", 1],
  [4, "b", 1],
  [3, "b", 2],
  [2, "b", 1],
  [1, "b", 1],
].map(([id, status, v]) => [id as number, status as string, v as number]);
const LOOSE: [number, string | null][] = [
  [1, null],
  [1, "c"],
  [1, "b"],
  [2, "a"],
  [1, "a"],
];

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    await engine.create(
      "keyed",
      [
        ["id", INTEGER[engine.id]],
        ["status", TEXT[engine.id]],
        ["v", INTEGER[engine.id]],
      ],
      KEYED,
    );
    await engine.create(
      "loose",
      [
        ["v", INTEGER[engine.id]],
        ["w", TEXT[engine.id]],
      ],
      LOOSE,
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

/** Each engine's rows, twice, checked to be the same both times and on every engine. */
async function twiceEverywhere(
  table: "keyed" | "loose",
  stages: StructuredQuery["stages"],
): Promise<Value[][]> {
  const found: { engine: EngineId; rows: Value[][] }[] = [];
  for (const engine of engines) {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: SCHEMAS[engine.id], table },
      stages,
    };
    const resolved = resolve(query, metadataFrom(relationsFor(engine.id)));
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, { ...settings, maxRows: 2000 });
    for (let time = 0; time < 2; time++) {
      const rows = tidy(await run(engine, compiled.request, compiled.decoding, settings));
      found.push({ engine: engine.name, rows });
    }
  }
  const first = found[0]?.rows ?? [];
  for (const each of found) expect(each).toEqual({ engine: each.engine, rows: first });
  return first;
}

describe("a complete order", () => {
  it("is not written where the rows are asked for unordered", () => {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: SCHEMAS.duckdb, table: "keyed" },
      stages: [{ breakouts: [{ name: "status", expr: col("status") }] }],
    };
    const resolved = resolve(query, metadataFrom(relationsFor("duckdb")));
    const settings = { reportTimeZone: "UTC", weekStart: 1 as const, maxRows: 10 };
    const duckdb = engines.find((engine) => engine.id === "duckdb");
    if (duckdb === undefined) return;
    const ordered = compile(resolved, duckdb.dialect, settings).request.text;
    const unordered = compile(resolved, duckdb.dialect, { ...settings, unordered: true }).request
      .text;
    expect(ordered).toMatch(/ORDER BY/);
    expect(unordered).not.toMatch(/ORDER BY/);
    expect(unordered).toMatch(/LIMIT 10$/);
  });

  it("names the least frequent status by the groupings when counts tie", async () => {
    const count = call("count", []);
    expect(
      await twiceEverywhere("keyed", [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: count }],
          orderBy: [{ by: { type: "output", name: "count" }, direction: "asc" }],
          limit: 1,
        },
      ]),
    ).toEqual([["a", 1]]);
    // Every group, in the order of their counts and then their names.
    expect(
      await twiceEverywhere("keyed", [
        {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: count }],
          orderBy: [{ by: { type: "output", name: "count" }, direction: "asc" }],
        },
      ]),
    ).toEqual([
      ["a", 1],
      ["m", 1],
      ["z", 1],
      ["b", 7],
    ]);
  });

  it("takes rows of a table that tie in the order of its key", async () => {
    expect(
      await twiceEverywhere("keyed", [
        { fields: [col("id")], orderBy: [{ by: col("v"), direction: "asc" }], limit: 3 },
      ]),
    ).toEqual([[1], [2], [4]]);
    // Unsorted, a limit takes the first rows by the key.
    expect(await twiceEverywhere("keyed", [{ fields: [col("id")], limit: 2 }])).toEqual([[1], [2]]);
  });

  it("takes rows without a key that tie in the order of every column, missing last", async () => {
    expect(
      await twiceEverywhere("loose", [
        { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }], limit: 3 },
      ]),
    ).toEqual([
      [1, "a"],
      [1, "b"],
      [1, "c"],
    ]);
    expect(
      await twiceEverywhere("loose", [
        { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }] },
      ]),
    ).toEqual([
      [1, "a"],
      [1, "b"],
      [1, "c"],
      [1, null],
      [2, "a"],
    ]);
  });

  it("takes rows of a later step that tie in the order of every column", async () => {
    expect(
      await twiceEverywhere("keyed", [
        {
          breakouts: [
            { name: "status", expr: col("status") },
            { name: "v", expr: col("v") },
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
        {
          fields: [col("status"), col("count")],
          orderBy: [{ by: col("count"), direction: "asc" }],
          limit: 3,
        },
      ]),
    ).toEqual([
      ["a", 1],
      ["b", 1],
      ["m", 1],
    ]);
  });
});
