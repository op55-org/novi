import type { ColumnInfo, Expr, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, duckdb, renderNative, tryCompile } from "../src/index.ts";
import { DUCKDB } from "./engines/duckdb.ts";
import { forEachDialect, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, relations, schemaOf } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { expectNested } from "./nested-arrays.ts";
import { BIN, compiled, createStaged, DAY } from "./staged.ts";
import { createStored, FILTERS, relation as storedRelation } from "./stored-doubles.ts";
import { NY, STORAGES, timesQuery, timesRelation } from "./stored-times.ts";
import { summary, WRITTEN } from "./written-sql.ts";

/**
 * What only DuckDB is held to: how its planner reads what the compiler
 * writes. What the SQL means is held by the suites every engine runs.
 */

forEachEngine(
  ({ engines, it }) => {
    describe("DuckDB's filters on stored times", () => {
      it("push a range on a stored column into the scan", async () => {
        const [duckdb] = engines;
        if (duckdb === undefined) return;
        await duckdb.raw(
          `CREATE TABLE main.times AS SELECT range AS id,
         TIMESTAMPTZ '2026-01-01 00:00:00+00' + to_minutes(range) AS "instant",
         TIMESTAMP '2026-01-01 00:00:00' + to_minutes(range) AS "local",
         CAST(TIMESTAMP '2026-01-01' + to_minutes(range) AS DATE) AS "day",
         1767225600 + range * 60 AS "seconds",
         (1767225600 + range * 60) * 1000 AS "millis",
         CAST(TIMESTAMPTZ '2026-01-01 00:00:00+00' + to_minutes(range) AS VARCHAR) AS "text"
       FROM range(50000)`,
          [],
        );
        const metadata = metadataFrom([timesRelation("main", duckdb.descriptor.types)]);
        for (const spec of STORAGES.filter((s) => s.storage !== "iso-text")) {
          const query = timesQuery("main", call("=", [col(spec.name), lit("2026-01-15", "date")]));
          const compiled = compile(resolve(query, metadata), duckdb.dialect, {
            reportTimeZone: NY,
            sourceTimeZone: NY,
            weekStart: 1,
          });
          const plan = (
            await duckdb.raw(`EXPLAIN ${compiled.request.text}`, compiled.request.params)
          )
            .map((row) => String(row[1]))
            .join("\n");
          // The scan of the table lists the filter on the bare column.
          expect({ storage: spec.storage, plan }).toEqual({
            storage: spec.storage,
            plan: expect.stringMatching(new RegExp(`Filters:[\\s\\S]*\\b${spec.name}\\s*(>=|=)`)),
          });
          const rows = await run(duckdb, compiled.request, compiled.decoding, {
            reportTimeZone: NY,
            sourceTimeZone: NY,
          });
          // January 15th in New York: 1,440 minutes (the date column holds UTC days).
          expect({ storage: spec.storage, count: rows.length }).toEqual({
            storage: spec.storage,
            count: 1440,
          });
        }
      });
    });

    describe("DuckDB's filters moved into the stage before", () => {
      beforeAll(async () => {
        for (const engine of engines) await createStaged(engine);
      });

      it("scan with the range on the stored column", async () => {
        for (const duckdb of engines) {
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
            const plan = (
              await duckdb.raw(`EXPLAIN ${statement.request.text}`, statement.request.params)
            )
              .map((row) => String(row[1]))
              .join("\n");
            expect(plan).toMatch(/Filters:[\s\S]*\b(x|at)\s*>=/);
          }
        }
      });
    });

    describe("DuckDB's doubles stored infinite or not a number", () => {
      beforeAll(async () => {
        for (const engine of engines) await createStored(engine);
      });

      it("leave doubles that are not finite out by a filter pushed into the scan, on the column as stored", async () => {
        for (const duckdb of engines) {
          const metadata = metadataFrom([storedRelation(duckdb)]);
          for (const [label, filter] of FILTERS.slice(0, 4)) {
            const query: StructuredQuery = {
              type: "structured",
              version: 1,
              datasourceId: DATASOURCE,
              source: { type: "table", schema: schemaOf(duckdb.id), table: "stored" },
              stages: [{ filters: [filter], fields: [col("id")] }],
            };
            const compiled = compile(resolve(query, metadata), duckdb.dialect, {
              reportTimeZone: "UTC",
              weekStart: 1,
            });
            const plan = (
              await duckdb.raw(`EXPLAIN ${compiled.request.text}`, compiled.request.params)
            )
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
        }
      });
    });
    describe("DuckDB's widest unsigned whole numbers", () => {
      it("compare with constants exactly, as stored, and refuse other whole numbers", async () => {
        for (const duckdb of engines) {
          const largest = "340282366920938463463374607431768211455";
          await duckdb.create(
            "unsigned",
            [
              ["id", "INTEGER"],
              ["x", "UHUGEINT"],
              ["y", "INTEGER"],
            ],
            [
              [1, largest, 1],
              [2, "0", -1],
              [3, null, 0],
            ],
          );
          const info = (name: string, databaseType: string): ColumnInfo => ({
            name,
            displayName: name,
            baseType: "integer",
            databaseType,
            semanticType: null,
            temporalStorage: null,
            primaryKey: name === "id",
            foreignKey: null,
            visibility: "visible",
            display: null,
            fingerprint: null,
          });
          const metadata = metadataFrom([
            {
              schema: schemaOf(duckdb.id),
              name: "unsigned",
              displayName: "unsigned",
              columns: [info("id", "INTEGER"), info("x", "UHUGEINT"), info("y", "INTEGER")],
            },
          ]);
          const ids = async (filter: Expr) => {
            const resolved = resolve(
              {
                type: "structured",
                version: 1,
                datasourceId: DATASOURCE,
                source: { type: "table", schema: schemaOf(duckdb.id), table: "unsigned" },
                stages: [
                  {
                    filters: [filter],
                    fields: [col("id")],
                    orderBy: [{ by: col("id"), direction: "asc" }],
                  },
                ],
              },
              metadata,
            );
            const result = tryCompile(resolved, duckdb.dialect, {
              reportTimeZone: "UTC",
              weekStart: 1,
            });
            if (!result.ok) return result.diagnostics.map((diagnostic) => diagnostic.code);
            const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
            return (await run(duckdb, result.request, result.decoding, zones)).map((row) => row[0]);
          };
          const x = col("x");
          expect(await ids(call("<", [x, lit(1)]))).toEqual([2]);
          expect(await ids(call(">=", [x, lit(1)]))).toEqual([1]);
          expect(
            await ids(call(">", [x, lit("99999999999999999999999999999999999999", "number")])),
          ).toEqual([1]);
          expect(await ids(call(">", [x, lit(-1)]))).toEqual([1, 2]);
          expect(await ids(call("=", [x, lit(-1)]))).toEqual([]);
          expect(await ids(call("!=", [x, lit(0)]))).toEqual([1, 3]);
          expect(await ids(call("in", [x, lit(-1), lit(0)]))).toEqual([2]);
          expect(await ids(call("=", [x, x]))).toEqual([1, 2]);
          expect(await ids(call("=", [x, col("y")]))).toEqual(["unsupported-function"]);
        }
      });
    });
  },
  { of: [DUCKDB] },
);

describe("DuckDB's exact numbers", () => {
  it("are bound as written", () => {
    expectBinding(duckdb, [
      ["-99999999999999999999999999999999999999", "bound"],
      [`0.${"1".repeat(37)}`, "bound"],
    ]);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("nested arrays", () => {
      it("answer as the engine answers the text as written, never read as an optional clause", async () => {
        for (const engine of engines) await expectNested(engine, ["literal", "brackets", "one"]);
      });
    });

    describe("a column the database spells in other letters than its field", () => {
      const field = (name: string, more: Partial<ColumnInfo> = {}): ColumnInfo => ({
        name,
        displayName: name,
        baseType: "integer",
        databaseType: "INTEGER",
        semanticType: null,
        temporalStorage: null,
        primaryKey: false,
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
        ...more,
      });
      const table = (name: string, columns: ColumnInfo[]) => ({
        schema: "main",
        name,
        displayName: name,
        columns,
      });
      // DuckDB finds QTY by `qty`, and no COÛT by `coût`.
      const spelled = metadataFrom([
        table("prices", [
          field("coût", { storedAs: "COÛT" }),
          field("qty", { storedAs: "QTY" }),
          field("clé", {
            storedAs: "CLÉ",
            foreignKey: { schema: "main", table: "regions", column: "numéro" },
          }),
        ]),
        table("regions", [
          field("numéro", { storedAs: "NUMÉRO", primaryKey: true }),
          field("été", { storedAs: "ÉTÉ" }),
        ]),
      ]);
      beforeAll(async () => {
        for (const engine of engines)
          for (const text of [
            'CREATE TABLE main.prices AS SELECT * FROM (VALUES (7, 1, 10), (9, 2, 20)) AS v("COÛT", "QTY", "CLÉ")',
            'CREATE TABLE main.regions AS SELECT * FROM (VALUES (10, 3), (20, 4)) AS v("NUMÉRO", "ÉTÉ")',
          ])
            await engine.raw(text, []);
      });

      it("is read by the database's spelling in the table, a join, a lookup and a row policy", async () => {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: "main", table: "prices" },
          stages: [
            {
              joins: [
                {
                  alias: "place",
                  source: { type: "table", schema: "main", table: "regions" },
                  strategy: "left",
                  on: call("=", [col("clé"), col("numéro", { join: "place" })]),
                },
              ],
              fields: [
                col("coût"),
                col("qty"),
                col("été", { join: "place" }),
                col("été", { via: ["clé"] }),
              ],
              filters: [call(">", [col("qty"), lit(1)])],
              orderBy: [{ by: col("coût"), direction: "asc" }],
            },
          ],
        };
        const resolved = resolve(query, spelled);
        expect(resolved.diagnostics).toEqual([]);
        for (const engine of engines) {
          const statement = compile(resolved, engine.dialect, {
            reportTimeZone: "UTC",
            weekStart: 1,
            rowPolicy: ({ table }) =>
              table === "prices" ? call(">", [col("coût"), lit(0)]) : undefined,
          });
          const rows = await run(engine, statement.request, statement.decoding, {
            reportTimeZone: "UTC",
            sourceTimeZone: "UTC",
          });
          expect(rows).toEqual([[9, 2, 4, 4]]);
        }
      });

      it("is read by the database's spelling in a SQL question's field filter", async () => {
        const prices = spelled.table({ schema: "main", table: "prices" });
        const rendered = renderNative(
          {
            type: "native",
            version: 1,
            language: "sql",
            datasourceId: DATASOURCE,
            text: 'select "QTY" from main.prices where {{cost}}',
            tags: [
              {
                name: "cost",
                displayName: "Cost",
                kind: "field-filter",
                type: "number",
                field: { schema: "main", table: "prices", column: "coût" },
              },
            ],
          },
          { cost: 9 },
          duckdb,
          {
            reportTimeZone: "UTC",
            weekStart: 1,
            now: 0,
            field: ({ column }) => prices?.columns.find((each) => each.name === column),
          },
        );
        for (const engine of engines)
          expect(await engine.raw(rendered.text, rendered.params)).toEqual([[2]]);
      });
    });
  },
  { of: [DUCKDB] },
);

forEachDialect(
  () => {
    describe("DuckDB's SQL, as text", () => {
      it("writes a month in the report's zone", () => {
        const text = compile(
          resolve(summary("duckdb", "main"), metadataFrom(relations("duckdb"))),
          duckdb,
          WRITTEN,
        ).request.text;
        expect(text).toContain(
          "DATE_TRUNC('month', TIMEZONE(CAST($1 AS VARCHAR), t0.\"created_at\"))",
        );
      });

      it("maps an interruption to a cancelled query", () => {
        expect(duckdb.mapError(new Error("INTERRUPT Error: Interrupted!")).code).toBe(
          "query-cancelled",
        );
      });
    });
  },
  { of: [DUCKDB] },
);
