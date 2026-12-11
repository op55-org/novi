import type { ColumnInfo, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, openEngines, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, type EngineId, INTEGER, SCHEMAS, TEXT } from "./fixtures.ts";

/**
 * Which rows a limit takes. Where a stage is sorted, the order is complete
 * where the stage can tell its rows apart: rows that tie on what the
 * person sorted by are told apart by the groupings, the table's key, or
 * the groupings of the summary the stage reads, missing values last; each
 * such question runs twice on every engine and gives the same rows. A
 * stage with no order takes some rows (`ResolvedStage.someRows`): in the
 * order its engine reads the table in for nothing (`Dialect.freeOrder`),
 * where it has one, else in none. Rows are written in the reverse of the
 * key's order, so an engine that returns them as it found them, or as it
 * hashed them, picks other rows.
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
  const found: { engine: string; rows: Value[][] }[] = [];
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

/** One engine's statement and rows for a question on `table`, the rows as the engine gave them. */
async function on(
  engine: Engine,
  table: "keyed" | "loose",
  stages: StructuredQuery["stages"],
): Promise<{ text: string; rows: Value[][] }> {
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
  const rows = tidy(await run(engine, compiled.request, compiled.decoding, settings));
  return { text: compiled.request.text, rows };
}

/** Whether a dialect reads `keyed` in the order of its key for nothing. */
const keyIsFree = (engine: Engine): boolean =>
  (engine.dialect.freeOrder?.(relationsFor(engine.id)[0] as RelationInfo) ?? []).length > 0;

/** The rows as a set: sorted, so rows in any order compare. */
const asSet = (rows: Value[][]): string[] => rows.map((row) => JSON.stringify(row)).sort();

describe("some rows", () => {
  it("are taken in the order a table is read in for nothing, where it has one, else in none", async () => {
    for (const engine of engines) {
      const { text, rows } = await on(engine, "keyed", [{ fields: [col("id")], limit: 2 }]);
      expect(text, engine.name).toMatch(/LIMIT 2$/);
      if (keyIsFree(engine)) {
        // Only the key, as stored and ascending as the engine reads it: no other key.
        expect(text, engine.name).toMatch(/ORDER BY [^,\n]*id\W* ASC\nLIMIT 2$/);
        expect(rows, engine.name).toEqual([[1], [2]]);
      } else {
        expect(text, engine.name).not.toMatch(/ORDER BY/);
        expect(rows, engine.name).toHaveLength(2);
        expect(new Set(rows.flat()).size, engine.name).toBe(2);
      }
    }
  });

  it("are taken where a table has no key, and leave the result with no order", async () => {
    for (const engine of engines) {
      const limited = await on(engine, "loose", [{ fields: [col("v"), col("w")], limit: 3 }]);
      expect(limited.text, engine.name).not.toMatch(/ORDER BY/);
      expect(limited.rows, engine.name).toHaveLength(3);
      // Under the most a result holds, with no limit of its own, every row comes.
      const whole = await on(engine, "loose", [{ fields: [col("v"), col("w")] }]);
      expect(whole.text, engine.name).not.toMatch(/ORDER BY/);
      expect(asSet(whole.rows), engine.name).toEqual(asSet(LOOSE));
    }
  });

  it("of a summary with a limit and no sort are any of its groups", async () => {
    for (const engine of engines) {
      const { text, rows } = await on(engine, "keyed", [
        { breakouts: [{ name: "status", expr: col("status") }], limit: 2 },
      ]);
      expect(text, engine.name).not.toMatch(/ORDER BY/);
      expect(rows, engine.name).toHaveLength(2);
      for (const [status] of rows) expect(["a", "b", "m", "z"], engine.name).toContain(status);
    }
  });

  it("are taken by a later step of a step with no order", async () => {
    for (const engine of engines) {
      const { text, rows } = await on(engine, "loose", [
        { fields: [col("v"), col("w")] },
        { filters: [call("=", [col("v"), lit(1)])], limit: 2 },
      ]);
      expect(text, engine.name).not.toMatch(/ORDER BY/);
      expect(rows, engine.name).toHaveLength(2);
      for (const [v] of rows) expect(v, engine.name).toBe(1);
    }
  });
});

describe("a complete order", () => {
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
  });

  it("is the person's sort alone on a table without a key: rows that tie come in any order", async () => {
    for (const engine of engines) {
      const sorted = await on(engine, "loose", [
        { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }] },
      ]);
      // Sorted by v and by nothing else: no column is added to tell ties apart.
      expect(sorted.text.split("ORDER BY")[1] ?? "", engine.name).not.toMatch(/\bw\b/);
      expect(
        sorted.rows.map(([v]) => v),
        engine.name,
      ).toEqual([1, 1, 1, 1, 2]);
      expect(asSet(sorted.rows), engine.name).toEqual(asSet(LOOSE));
      const limited = await on(engine, "loose", [
        { fields: [col("v"), col("w")], orderBy: [{ by: col("v"), direction: "asc" }], limit: 3 },
      ]);
      expect(limited.rows, engine.name).toHaveLength(3);
      for (const [v] of limited.rows) expect(v, engine.name).toBe(1);
    }
  });

  it("takes rows of a later step that tie in the order of the summary's groupings", async () => {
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
