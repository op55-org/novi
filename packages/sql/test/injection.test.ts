import type { ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, type Dialect, renderNative } from "../src/index.ts";
import { type Engine, forEachDialect, forEachEngine, run, skippingFor } from "./engines.ts";
import { DATASOURCE, type EngineId, relations, schemaOf, tableQuery } from "./fixtures.ts";

/**
 * Injection: names and values people or databases supply cannot change a
 * statement's structure. Values are bound; real names are quoted; names
 * Novi or people make up never reach the SQL at all.
 */

const HOSTILE_TABLE = `we"ird'; DROP TABLE orders; --`;
const HOSTILE_COLUMNS = [
  `co"l`,
  `x'); DELETE FROM orders; --`,
  "`tick`",
  "[bracket]",
  "$1 ? :a @b {{c}}",
];
const HOSTILE_VALUES = [
  `'; DROP TABLE orders; --`,
  `" OR 1=1 --`,
  "\\'; SELECT 1; --",
  "%_!",
  "{{tag}}",
  "$1",
  "?",
  "\u0000",
];

const column = (name: string): ColumnInfo => ({
  name,
  displayName: `Display ${name}`,
  baseType: "string",
  databaseType: null,
  semanticType: null,
  temporalStorage: null,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

const hostileRelation = (engine: EngineId): RelationInfo => ({
  schema: schemaOf(engine),
  name: HOSTILE_TABLE,
  displayName: `"); DROP TABLE x; --`,
  columns: HOSTILE_COLUMNS.map(column),
});

const metadataFor = (engine: EngineId) =>
  metadataFrom([...relations(engine), hostileRelation(engine)]);

const compileOn = (engine: Engine, query: StructuredQuery) => {
  const resolved = resolve(query, metadataFor(engine.id));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
};

forEachEngine(({ engines, descriptor, it }) => {
  const { plainNames } = descriptor.differences;
  const named = skippingFor(it, plainNames);
  beforeAll(async () => {
    if (plainNames !== undefined) return;
    for (const engine of engines) {
      await engine.create(
        HOSTILE_TABLE,
        HOSTILE_COLUMNS.map((c) => [c, engine.descriptor.types.text]),
        [HOSTILE_COLUMNS.map((c) => `value of ${c}`)],
      );
    }
  });

  describe("identifiers", () => {
    named("reads tables and columns with hostile names, quoted exactly as given", async () => {
      for (const engine of engines) {
        const query: StructuredQuery = {
          ...tableQuery(engine.id, "orders"),
          source: { type: "table", schema: schemaOf(engine.id), table: HOSTILE_TABLE },
          stages: [{ filters: [call("not-null", [col(HOSTILE_COLUMNS[1] as string)])] }],
        };
        const compiled = compileOn(engine, query);
        const rows = await run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: "UTC",
        });
        expect(rows).toEqual([HOSTILE_COLUMNS.map((c) => `value of ${c}`)]);
        // Display names never reach the statement.
        expect(compiled.request.text).not.toContain("Display");
        expect(compiled.request.text).not.toContain("DROP TABLE x");
      }
    });
  });

  describe("values", () => {
    it("match only themselves when run", async () => {
      for (const engine of engines) {
        for (const value of HOSTILE_VALUES.filter((v) => v !== "\u0000")) {
          const query = tableQuery(engine.id, "orders", {
            filters: [
              call("or", [
                call("=", [col("status"), lit(value)]),
                call("contains", [col("status"), lit(value)]),
              ]),
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
          });
          const compiled = compileOn(engine, query);
          const rows = await run(engine, compiled.request, compiled.decoding, {
            reportTimeZone: "UTC",
            sourceTimeZone: "UTC",
          });
          expect({ engine: engine.name, value, rows }).toEqual({
            engine: engine.name,
            value,
            rows: [[0]],
          });
        }
      }
    });
  });
});

forEachDialect(({ id, dialect }) => {
  describe("identifiers", () => {
    it("refuses a name it cannot write", () => {
      expect(() => dialect.quoteIdentifier("a\u0000b")).toThrow();
    });
  });

  describe("values", () => {
    /** The statement's text for a filter with `value`, which must not depend on it. */
    const textWith = (
      dialect: Dialect,
      engine: EngineId,
      filter: (value: string) => Expr,
      value: string,
    ) => {
      const query = tableQuery(engine, "orders", { filters: [filter(value)] });
      return compile(resolve(query, metadataFrom(relations(engine))), dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      }).request;
    };

    const filters: ((value: string) => Expr)[] = [
      (value) => call("=", [col("status"), lit(value)]),
      (value) => call("in", [col("status"), lit(value), lit("x")]),
      (value) => call("contains", [col("status"), lit(value)]),
      (value) => call("starts-with", [col("status"), lit(value)], { caseSensitive: true }),
      (value) => call("ends-with", [call("concat", [col("status"), lit(value)]), lit(value)]),
      (value) => call("=", [call("replace", [col("status"), lit(value), lit(value)]), lit(value)]),
    ];

    it("are bound as parameters, so the statement is the same whatever they are", () => {
      for (const filter of filters) {
        const benign = textWith(dialect, id, filter, "plain");
        for (const value of HOSTILE_VALUES) {
          const hostile = textWith(dialect, id, filter, value);
          expect(hostile.text).toBe(benign.text);
          expect(hostile.params).toHaveLength(benign.params.length);
        }
      }
    });
  });

  describe("names Novi and people make", () => {
    it("never become identifiers", () => {
      const query: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: schemaOf(id), table: "orders" },
        stages: [
          {
            joins: [
              {
                alias: "zzjoinalias",
                source: { type: "table", schema: schemaOf(id), table: "people" },
                strategy: "left",
                on: call("=", [col("user_id"), col("id", { join: "zzjoinalias" })]),
              },
            ],
            custom: [
              { name: "zzcustomname", expr: lit(1), displayName: `"); DROP TABLE orders; --` },
            ],
            breakouts: [
              {
                name: "zzbreakoutname",
                expr: col("name", { join: "zzjoinalias" }),
                displayName: "zz display",
              },
            ],
            aggregations: [
              {
                name: "zzaggregationname",
                expr: call("sum", [{ type: "custom", name: "zzcustomname" }]),
              },
            ],
          },
          { filters: [call(">", [col("zzaggregationname"), lit(1)])] },
        ],
      };
      const text = compile(resolve(query, metadataFrom(relations(id))), dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      }).request.text;
      expect(text).not.toMatch(/zz|DROP/);
    });

    it("options outside their closed sets are diagnostics, never text", () => {
      const query = tableQuery(id, "orders", {
        breakouts: [
          {
            name: "b",
            expr: call("time-bucket", [col("created_at")], {
              unit: "month'); DROP TABLE orders; --",
            }),
          },
        ],
      });
      expect(() =>
        compile(resolve(query, metadataFrom(relations(id))), dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
        }),
      ).toThrow(/^Choose the unit of Truncate: [a-z, ]+\.$/);
    });
  });

  describe("a resolved query changed after resolving", () => {
    it("cannot smuggle words into the statement", () => {
      const metadata = metadataFrom(relations(id));
      const bucket = resolve(
        tableQuery(id, "orders", {
          breakouts: [
            { name: "b", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
          ],
        }),
        metadata,
      );
      const breakout = bucket.stages[0]?.breakouts[0]?.expr;
      if (breakout?.kind === "call") breakout.options = { unit: "month'); DROP TABLE orders; --" };
      expect(() => compile(bucket, dialect, { reportTimeZone: "UTC", weekStart: 1 })).toThrow(
        /no SQL word/,
      );

      const joined = resolve(
        tableQuery(id, "orders", {
          joins: [
            {
              alias: "p",
              source: { type: "table", schema: schemaOf(id), table: "products" },
              strategy: "left",
              on: call("=", [col("product_id"), col("id", { join: "p" })]),
            },
          ],
        }),
        metadata,
      );
      const join = joined.stages[0]?.joins[0];
      if (join) join.strategy = "cross join x; --" as never;
      expect(() => compile(joined, dialect, { reportTimeZone: "UTC", weekStart: 1 })).toThrow(
        /cannot do a/,
      );
    });
  });

  describe("template tag values", () => {
    it("are bound, never written into the text", () => {
      const query = {
        type: "native" as const,
        version: 1 as const,
        language: "sql",
        datasourceId: DATASOURCE,
        text: "select * from t where a = {{a}} and {{f}}",
        tags: [
          { name: "a", kind: "value" as const, type: "text" as const },
          {
            name: "f",
            kind: "field-filter" as const,
            type: "text" as const,
            operator: "contains" as const,
            field: { schema: null, table: "t", column: `c"; drop` },
          },
        ],
      };
      const options = { reportTimeZone: "UTC", weekStart: 1, now: 0 };
      // The same value in both, as each hostile one is: a dialect that names
      // its parameters binds equal values once (`Dialect.namesParams`).
      const benign = renderNative(query, { a: "plain", f: "plain" }, dialect, options);
      for (const value of HOSTILE_VALUES) {
        const hostile = renderNative(query, { a: value, f: value }, dialect, options);
        expect(hostile.text).toBe(benign.text);
        expect(hostile.params[0]).toBe(value);
      }
    });
  });
});
