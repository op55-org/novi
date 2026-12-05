import type { NativeQuery, StructuredQuery } from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type NestedQuestion } from "../src/index.ts";
import { type Engine, openEngines, run, tidy } from "./engines.ts";
import { DATASOURCE, type EngineId, relations, SCHEMAS, tableQuery } from "./fixtures.ts";
import { everywhere } from "./harness.ts";

/** Whole queries on every engine: joins, stages, saved questions, row policies, sorting, limits. */

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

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
            source: { type: "table", schema: SCHEMAS[engine], table: "products" },
            strategy: "inner",
            on: call("=", [col("product_id"), col("id", { join: "p" })]),
          },
          {
            alias: "v",
            source: { type: "table", schema: SCHEMAS[engine], table: "vendors" },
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
            source: { type: "table", schema: SCHEMAS[engine.id], table: "people" },
            strategy: "full",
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
        { ...query, source: { type: "question", questionId: "q1" } } as unknown as StructuredQuery,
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
      expect({ engine: engine.id, rows }).toEqual({
        engine: engine.id,
        rows: [[135.75, "Gadgets"]],
      });
    }
  });

  it("inlines a native question, renaming its columns by position", async () => {
    for (const engine of engines) {
      const table = SCHEMAS[engine.id] === null ? '"people"' : `"${SCHEMAS[engine.id]}"."people"`;
      const native: NativeQuery = {
        type: "native",
        version: 1,
        datasourceId: DATASOURCE,
        text: `select name as "who", id as "who" from ${table} where id <= {{max}} -- trailing comment`,
        tags: [{ name: "max", kind: "value", type: "number" }],
      };
      const metadata = metadataFrom(relations(engine.id), {
        n1: {
          name: "People",
          columns: [
            { name: "who", displayName: "Who", baseType: "string", kind: "raw", role: "dimension" },
            {
              name: "who_2",
              displayName: "Who 2",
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
      expect({ engine: engine.id, rows }).toEqual({ engine: engine.id, rows: [["Bo"], ["Ana"]] });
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
      expect({ engine: engine.id, rows }).toEqual({ engine: engine.id, rows: [[4]] });
    }
  });
});
