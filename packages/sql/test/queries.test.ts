import type { NativeQuery, ParameterValues, StructuredQuery } from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect } from "vitest";
import { type CompileOptions, compile, type NestedQuestion, renderNative } from "../src/index.ts";
import { type Engine, forEachEngine, run, tidy } from "./engines.ts";
import {
  DATASOURCE,
  type EngineId,
  nativeTable,
  relations,
  schemaOf,
  tableQuery,
} from "./fixtures.ts";
import { everywhere } from "./harness.ts";

/** Whole queries on every engine: joins, stages, saved questions, row policies, sorting, limits. */

forEachEngine(({ engines, it }) => {
  describe("sorting and limits", () => {
    it("puts missing values last in both directions", async () => {
      for (const direction of ["asc", "desc"] as const) {
        const rows = await everywhere(engines, (engine) =>
          tableQuery(engine, "orders", {
            fields: [col("total")],
            orderBy: [
              { by: col("total"), direction },
              { by: col("id"), direction: "asc" },
            ],
          }),
        );
        const totals = rows.map((row) => row[0]);
        expect(totals.at(-1)).toBeNull();
        expect(totals.slice(0, 2)).toEqual(direction === "asc" ? [0, 5.25] : [100, 42]);
      }
    });

    it("sorts a summary by its groupings by default, missing last", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(engine, "orders", {
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        }),
      );
      expect(rows).toEqual([
        ["Paid", 1],
        ["paid", 4],
        ["pending", 1],
        ["refunded", 1],
        [null, 1],
      ]);
    });

    it("caps rows at the stage's limit and the caller's maximum", async () => {
      const query = (engine: EngineId) =>
        tableQuery(engine, "orders", {
          fields: [col("id")],
          orderBy: [{ by: col("id"), direction: "desc" }],
          limit: 3,
        });
      expect(await everywhere(engines, query)).toEqual([[8], [7], [6]]);
      expect(await everywhere(engines, query, { maxRows: 2 })).toEqual([[8], [7]]);
    });
  });

  describe("joins", () => {
    it("follows foreign keys with one left join per path", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(engine, "orders", {
          fields: [
            col("id"),
            col("category", { via: ["product_id"] }),
            col("title", { via: ["product_id"] }),
            col("country", { via: ["product_id", "vendor_id"] }),
            col("name", { via: ["user_id"] }),
          ],
          filters: [call("<", [col("id"), lit(5)])],
          orderBy: [{ by: col("id"), direction: "asc" }],
        }),
      );
      expect(rows).toEqual([
        [1, "Gadgets", "Widget", "US", "Ana"],
        [2, "Gadgets", "Gizmo 100% _new_", "ME", "Ana"],
        [3, "Gadgets", "Widget", "US", "Bo"],
        [4, null, "Doohickey", null, "Bo"],
      ]);
    });

    it("joins tables explicitly, each condition reading the joins before it", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(engine, "orders", {
          joins: [
            {
              alias: "p",
              source: { type: "table", schema: schemaOf(engine), table: "products" },
              strategy: "inner",
              on: call("=", [col("product_id"), col("id", { join: "p" })]),
            },
            {
              alias: "v",
              source: { type: "table", schema: schemaOf(engine), table: "vendors" },
              strategy: "left",
              on: call("=", [col("vendor_id", { join: "p" }), col("id", { join: "v" })]),
            },
          ],
          breakouts: [{ name: "vendor", expr: col("name", { join: "v" }) }],
          aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
        }),
      );
      expect(rows).toEqual([
        ["Acme", 15.75],
        ["Globex", 120],
        [null, 42],
      ]);
    });

    it("returns joined columns by default as alias__name", async () => {
      for (const engine of engines) {
        const query = tableQuery(engine.id, "orders", {
          joins: [
            {
              alias: "people",
              source: { type: "table", schema: schemaOf(engine.id), table: "people" },
              // Where the engine has no full join, a left join names its columns alike.
              strategy: engine.dialect.joinStrategies.has("full") ? "full" : "left",
              on: call("=", [col("user_id"), col("id", { join: "people" })]),
            },
          ],
        });
        const resolved = resolve(query, metadataFrom(relations(engine.id)));
        const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
        expect(compiled.columns.map((column) => column.name).slice(6)).toEqual([
          "created_at",
          "people__id",
          "people__name",
          "people__email",
          "people__signed_up",
          "people__active",
        ]);
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        expect(rows).toHaveLength(8);
        expect(rows.every((row) => row.length === 12)).toBe(true);
      }
    });
  });

  describe("stages", () => {
    it("counts the rows under custom columns no output reads", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(engine, "orders", {
          custom: [
            { name: "twice", expr: call("*", [col("quantity"), lit(2)]) },
            { name: "again", expr: call("+", [custom("twice"), lit(1)]) },
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        }),
      );
      expect(rows).toEqual([[8]]);
    });

    it("filters and sorts a summary in a later stage", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(
          engine,
          "orders",
          {
            breakouts: [{ name: "user_id", expr: col("user_id") }],
            aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
          },
          {
            filters: [call(">", [col("sum_total"), lit(10)])],
            orderBy: [{ by: col("sum_total"), direction: "desc" }],
          },
        ),
      );
      expect(rows).toEqual([
        [3, 107.75],
        [null, 42],
        [1, 30.5],
      ]);
    });

    it("computes an average of daily sums, with custom columns and limits in between", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(
          engine,
          "orders",
          {
            custom: [{ name: "net", expr: call("*", [col("total"), col("quantity")]) }],
            breakouts: [
              { name: "day", expr: call("time-bucket", [col("created_at")], { unit: "day" }) },
            ],
            aggregations: [{ name: "sum_net", expr: call("sum", [custom("net")]) }],
            orderBy: [{ by: { type: "output", name: "sum_net" }, direction: "desc" }],
            limit: 4,
          },
          {
            aggregations: [
              { name: "avg", expr: call("avg", [col("sum_net")]) },
              { name: "days", expr: call("count", []) },
            ],
          },
        ),
      );
      // Daily sums: 10.5, 40, 5.25 (+ null), 100, 38.75, 0 (a missing day): the four largest.
      expect(rows).toEqual([[(100 + 40 + 38.75 + 10.5) / 4, 4]]);
    });
  });

  describe("saved questions as sources", () => {
    const summary = (engine: EngineId): StructuredQuery =>
      tableQuery(engine, "orders", {
        breakouts: [{ name: "category", expr: col("category", { via: ["product_id"] }) }],
        aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      });

    it("inlines a structured question, reading its columns by name", async () => {
      for (const engine of engines) {
        const nested = resolve(summary(engine.id), metadataFrom(relations(engine.id)));
        const columns = nested.stages[0]!.outputs.map((output) => output.column).reverse();
        const metadata = metadataFrom(relations(engine.id), {
          q1: { name: "Revenue by category", columns },
        });
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: "0193a000-0000-7000-8000-0000000000a1" },
          stages: [
            {
              filters: [call("not-null", [col("category")])],
              fields: [col("sum_total"), col("category")],
            },
          ],
        };
        const outer = resolve(
          {
            ...query,
            source: { type: "question", questionId: "q1" },
          } as unknown as StructuredQuery,
          metadata,
        );
        expect(outer.diagnostics).toEqual([]);
        const questions: Record<string, NestedQuestion> = {
          q1: { type: "structured", resolved: nested },
        };
        const compiled = compile(outer, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          questions,
        });
        const rows = tidy(
          await run(engine, compiled.request, compiled.decoding, {
            reportTimeZone: "UTC",
            sourceTimeZone: "UTC",
          }),
        );
        expect({ engine: engine.name, rows }).toEqual({
          engine: engine.name,
          rows: [[135.75, "Gadgets"]],
        });
      }
    });

    it("inlines a SQL question whose two names differ only in case", async () => {
      for (const engine of engines) {
        const table = nativeTable(engine, "people");
        const native: NativeQuery = {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: DATASOURCE,
          // Names that clash where names ignore case (ClickHouse refuses two the same).
          text: `select name as "who", id as "WHO" from ${table} where id <= {{max}} -- trailing comment`,
          tags: [{ name: "max", kind: "value", type: "number" }],
        };
        const metadata = metadataFrom(relations(engine.id), {
          n1: {
            name: "People",
            columns: [
              {
                name: "who",
                displayName: "Who",
                reportedName: "who",
                baseType: "string",
                kind: "raw",
                role: "dimension",
              },
              {
                name: "who_2",
                displayName: "Who 2",
                reportedName: "WHO",
                baseType: "integer",
                kind: "raw",
                role: "dimension",
              },
            ],
          },
        });
        const outer = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "question", questionId: "n1" },
            stages: [{ fields: [col("who")], orderBy: [{ by: col("who_2"), direction: "desc" }] }],
          } as unknown as StructuredQuery,
          metadata,
        );
        expect(outer.diagnostics).toEqual([]);
        const compiled = compile(outer, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          questions: { n1: { type: "native", query: native, values: { max: 2 } } },
        });
        expect(compiled.request.text.startsWith("WITH n")).toBe(true);
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        expect({ engine: engine.name, rows }).toEqual({
          engine: engine.name,
          rows: [["Bo"], ["Ana"]],
        });
      }
    });
  });

  describe("sorting through stages", () => {
    it("keeps the order of a stage that sorts through later stages that neither group nor sort", async () => {
      const rows = await everywhere(engines, (engine) =>
        tableQuery(
          engine,
          "orders",
          {
            fields: [col("id"), col("total")],
            orderBy: [
              { by: col("total"), direction: "desc" },
              { by: col("id"), direction: "asc" },
            ],
          },
          { filters: [call("not-null", [col("total")])] },
          { custom: [{ name: "twice", expr: call("*", [col("total"), lit(2)]) }] },
        ),
      );
      expect(rows.map((row) => row[0])).toEqual([5, 7, 2, 1, 6, 3, 8]);
    });

    it("lets a stage that groups or sorts replace the order", async () => {
      const regrouped = await everywhere(engines, (engine) =>
        tableQuery(
          engine,
          "orders",
          { fields: [col("id"), col("status")], orderBy: [{ by: col("id"), direction: "desc" }] },
          {
            breakouts: [{ name: "status", expr: col("status") }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
        ),
      );
      // Grouped stages sort by their groupings, missing last.
      expect(regrouped.map((row) => row[0])).toEqual(["Paid", "paid", "pending", "refunded", null]);
      const resorted = await everywhere(engines, (engine) =>
        tableQuery(
          engine,
          "orders",
          { fields: [col("id")], orderBy: [{ by: col("id"), direction: "desc" }] },
          { orderBy: [{ by: col("id"), direction: "asc" }] },
        ),
      );
      expect(resorted.map((row) => row[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
  });

  describe("native questions built on", () => {
    const nativeQuery = (text: string, tags: NativeQuery["tags"] = []): NativeQuery => ({
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text,
      tags,
    });
    const onNative = (
      engine: Engine,
      native: NativeQuery,
      columns: { name: string; baseType: "integer" | "string" }[],
      stage: Record<string, unknown>,
      values: Record<string, unknown> = {},
      field?: CompileOptions["field"],
    ) => {
      const metadata = metadataFrom(relations(engine.id), {
        n1: {
          name: "Nested",
          columns: columns.map((column) => ({
            ...column,
            displayName: column.name,
            reportedName: column.name,
            kind: "raw" as const,
            role: "dimension" as const,
          })),
        },
      });
      const outer = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: "n1" },
          stages: [stage],
        } as unknown as StructuredQuery,
        metadata,
      );
      expect(outer.diagnostics).toEqual([]);
      return compile(outer, engine.dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
        field,
        questions: { n1: { type: "native", query: native, values: values as ParameterValues } },
      });
    };
    const rowsOf = async (engine: Engine, compiled: ReturnType<typeof compile>) =>
      tidy(
        await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        }),
      );

    it("drops one final statement separator and refuses two statements", async () => {
      for (const engine of engines) {
        for (const text of [
          "select 1 as n;",
          "select 1 as n ;  -- done\n",
          "select 1 as n; /* end */",
        ]) {
          const compiled = onNative(
            engine,
            nativeQuery(text),
            [{ name: "n", baseType: "integer" }],
            {
              fields: [col("n")],
            },
          );
          expect({ engine: engine.name, text, rows: await rowsOf(engine, compiled) }).toEqual({
            engine: engine.name,
            text,
            rows: [[1]],
          });
        }
        // A separator inside a string or comment is text, not a separator.
        const quoted = onNative(
          engine,
          nativeQuery("select ';' as n -- ; not a statement"),
          [{ name: "n", baseType: "string" }],
          { fields: [col("n")] },
        );
        expect(await rowsOf(engine, quoted)).toEqual([[";"]]);
        expect(() =>
          onNative(
            engine,
            nativeQuery("select 1 as n; select 2 as n"),
            [{ name: "n", baseType: "integer" }],
            {
              fields: [col("n")],
            },
          ),
        ).toThrow("must hold one statement");
      }
    });

    it("filters numbers a double would change exactly", async () => {
      for (const engine of engines) {
        const compiled = onNative(
          engine,
          nativeQuery(
            "select 9007199254740993 as id, 'a' as name union all select 9007199254740992 as id, 'b' as name",
          ),
          [
            { name: "id", baseType: "integer" },
            { name: "name", baseType: "string" },
          ],
          {
            fields: [col("name")],
            filters: [call("=", [col("id"), lit("9007199254740993", "number")])],
          },
        );
        expect({ engine: engine.name, rows: await rowsOf(engine, compiled) }).toEqual({
          engine: engine.name,
          rows: [["a"]],
        });
      }
    });

    it("render a field filter as it does when run alone", async () => {
      for (const engine of engines) {
        const info = relations(engine.id)
          .find((relation) => relation.name === "events")
          ?.columns.find((column) => column.name === "at_ms");
        expect(info?.temporalStorage).toBe("epoch-ms");
        const table = nativeTable(engine, "events");
        const native = nativeQuery(`select id from ${table} e where {{at}};`, [
          {
            name: "at",
            kind: "field-filter",
            type: "date-range",
            field: { schema: schemaOf(engine.id), table: "events", column: "at_ms", alias: "e" },
          },
        ]);
        const values = { at: { type: "absolute", from: "2026-03-08", to: "2026-03-08" } };
        const alone = renderNative(native, values as ParameterValues, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          now: Date.now(),
          field: () => info,
        });
        const direct = (await engine.raw(alone.text, alone.params)).map((row) => Number(row[0]));
        const nested = await rowsOf(
          engine,
          onNative(
            engine,
            native,
            [{ name: "id", baseType: "integer" }],
            { fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" }] },
            values,
            () => info,
          ),
        );
        expect({ engine: engine.name, direct, nested }).toEqual({
          engine: engine.name,
          direct: [1, 2],
          nested: [[1], [2]],
        });
      }
    });
  });

  describe("row policies", () => {
    it("limit a table's rows wherever it is read, before joins and aggregation", async () => {
      const policies = {
        orders: call("in", [col("user_id"), lit(1), lit(2)]),
        products: call("!=", [col("id"), lit(2)]),
      } as const;
      const rows = await everywhere(
        engines,
        (engine) =>
          tableQuery(engine, "orders", {
            breakouts: [{ name: "title", expr: col("title", { via: ["product_id"] }) }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          }),
        { rowPolicy: (table) => policies[table.table as keyof typeof policies] },
      );
      // Orders of users 1 and 2 only; the Gizmo row is hidden, so its order shows no title.
      expect(rows).toEqual([
        ["Doohickey", 1],
        ["Widget", 3],
        [null, 1],
      ]);
    });

    it("apply inside saved questions too", async () => {
      for (const engine of engines) {
        const metadata = metadataFrom(relations(engine.id));
        const nested = resolve(
          tableQuery(engine.id, "orders", { fields: [col("id"), col("total")] }),
          metadata,
        );
        const withQuestion = metadataFrom(relations(engine.id), {
          q: { name: "Orders", columns: nested.stages[0]!.outputs.map((output) => output.column) },
        });
        const outer = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "question", questionId: "q" },
            stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
          } as unknown as StructuredQuery,
          withQuestion,
        );
        const compiled = compile(outer, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          questions: { q: { type: "structured", resolved: nested } },
          rowPolicy: (table) =>
            table.table === "orders" ? call("=", [col("status"), lit("paid")]) : undefined,
        });
        expect(compiled.request.text).toContain("WHERE");
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        expect({ engine: engine.name, rows }).toEqual({ engine: engine.name, rows: [[4]] });
      }
    });
  });
});
