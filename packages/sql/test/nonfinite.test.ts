import type { Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, type NestedQuestion } from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, run, skippingFor, type Value } from "./engines.ts";
import { DATASOURCE, nativeTable, schemaOf } from "./fixtures.ts";
import {
  createJoined,
  createStored,
  described,
  FILTERS,
  joinedRelations,
  joinQuery,
  READ,
  relation,
  STORED,
  x,
} from "./stored-doubles.ts";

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

forEachEngine(({ engines, descriptor, it: each }) => {
  const nonFinite = descriptor.nonFinite;
  // An engine that stores no double that is not finite has nothing here to read as missing.
  const it = skippingFor(each, isLacking(nonFinite) ? nonFinite.lacking : undefined);
  beforeAll(async () => {
    if (isLacking(nonFinite)) return;
    for (const engine of engines) await createStored(engine);
  });

  type Path = "table" | "hand-written question" | "saved question";
  const PATHS: Path[] = ["table", "hand-written question", "saved question"];

  /** A query on the stored doubles, read along `path`. */
  async function rowsOf(engine: Engine, path: Path, stage: Stage): Promise<Value[][]> {
    const schema = schemaOf(engine.id);
    const table = { type: "table" as const, schema, table: "stored" };
    const base = { type: "structured" as const, version: 1 as const, datasourceId: DATASOURCE };
    const metadata = metadataFrom([relation(engine)], {
      n: { name: "N", columns: described(engine) },
      s: { name: "S", columns: described(engine) },
    });
    const questions: Record<string, NestedQuestion> = {
      n: {
        type: "native",
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: DATASOURCE,
          text: `select id, x from ${nativeTable(engine, "stored")}`,
          tags: [],
        },
        values: {},
      },
      s: {
        type: "structured",
        resolved: resolve(
          { ...base, source: table, stages: [{ fields: [col("id"), col("x")] }] },
          metadataFrom([relation(engine)]),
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
    });
  });

  describe("a join on two stored doubles", () => {
    it("never matches a value that is not finite", async () => {
      for (const engine of engines) {
        await createJoined(engine, { keys: 20, rows: 100 });
        const resolved = resolve(joinQuery(engine), metadataFrom(joinedRelations(engine)), {
          keyTypes: engine.dialect.keyTypes,
        });
        if (!descriptor.keys.doubles) {
          expect(resolved.diagnostics[0]?.message).toMatch(/cannot be matched exactly/);
          continue;
        }
        const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
        const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
        const rows = await run(engine, compiled.request, compiled.decoding, zones);
        // Each fact matches its one key; the infinities and not a number match nothing.
        expect({ engine: engine.id, rows }).toEqual({ engine: engine.id, rows: [[100]] });
      }
    });
  });
});
