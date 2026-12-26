import type { Expr, Stage, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, type Dialect } from "../src/index.ts";
import { type Engine, forEachDialect, forEachEngine, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";
import { ALL, BIN, compiled, createStaged, DAY, relation, settings } from "./staged.ts";

/**
 * A filter of a later stage on a bin or a time bucket the stage before made
 * is moved into that stage, where it is a range of the stored column. The
 * rows are the same as where it cannot move (the earlier stage given a
 * limit larger than its rows), on every engine; and the engine prunes with
 * it, as DuckDB's plan and ClickHouse's granules show.
 */

/** The stored column at the start of a range, as it is or read as a double. */
function fromX(dialect: Dialect): RegExp {
  const column = dialect.quoteIdentifier("x").replace(/[[\]]/g, "\\$&");
  return new RegExp(`\\.${column}(?: AS double\\))? >= `);
}

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) await createStaged(engine);
  });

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

    it("move into the saved question a stage reads, and through its stages", async () => {
      for (const engine of engines) {
        const metadata = metadataFrom([relation(engine.id)]);
        const question = (limit?: number) => {
          const query: StructuredQuery = {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table: "staged" },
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
        // Through both of the question's stages into the one that bins, the table's:
        // a range of the stored column there, which a limit keeps it out of.
        const stored = fromX(engine.dialect);
        expect(moved.request.text).toMatch(stored);
        expect(kept.request.text).not.toMatch(stored);
      }
    });

    it("stay where a right or full join would bring back rows the filter removes", async (context) => {
      for (const engine of engines) {
        if (!engine.dialect.joinStrategies.has("right")) {
          context.skip(
            `${engine.dialect.displayName} writes no right join (Dialect.joinStrategies).`,
          );
          return;
        }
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
                source: { type: "table", schema: schemaOf(engine.id), table: "staged" },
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
});

forEachDialect((descriptor) => {
  const { dialect } = descriptor;
  describe("filters on a bin or a bucket a stage before made", () => {
    it("move into the earlier stage only where that gives the same rows", () => {
      const filter = call("=", [col("b"), lit(0.6)]);
      const first = (limit?: number): Stage => ({
        breakouts: [{ name: "b", expr: BIN }],
        aggregations: [{ name: "count", expr: call("count", []) }],
        ...(limit === undefined ? {} : { limit }),
      });
      // Moved: the first select compares x with the bin's edges, and the outer one has no filter.
      const range = fromX(dialect);
      // What is applied after the first stage groups its rows.
      const outermost = (text: string) => text.slice(text.lastIndexOf("GROUP BY"));
      const moved = compiled(descriptor, [first(), { filters: [filter] }]).request.text;
      expect(moved).toMatch(range);
      expect(outermost(moved)).not.toMatch(/WHERE/);
      // Not past a limit, nor a filter reading two columns, nor a summary.
      for (const stages of [
        [first(5), { filters: [filter] }],
        [first(), { filters: [call("or", [filter, call("=", [col("count"), lit(1)])])] }],
        [first(), { filters: [call("=", [col("count"), lit(1)])] }],
      ] as Stage[][]) {
        const text = compiled(descriptor, stages).request.text;
        expect(text).not.toMatch(range);
        expect(outermost(text)).toMatch(/WHERE/);
      }
    });
  });
});
