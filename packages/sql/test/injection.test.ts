import type { ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  compile,
  type Dialect,
  duckdb,
  mysql,
  postgres,
  renderNative,
  sqlite,
} from "../src/index.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { DATASOURCE, type EngineId, relations, SCHEMAS, tableQuery } from "./fixtures.ts";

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
  semanticType: null,
  temporalStorage: null,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

const hostileRelation = (engine: EngineId): RelationInfo => ({
  schema: SCHEMAS[engine],
  name: HOSTILE_TABLE,
  displayName: `"); DROP TABLE x; --`,
  columns: HOSTILE_COLUMNS.map(column),
});

const metadataFor = (engine: EngineId) =>
  metadataFrom([...relations(engine), hostileRelation(engine)]);

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
    const name =
      SCHEMAS[engine.id] === null
        ? quote(HOSTILE_TABLE)
        : `${quote(SCHEMAS[engine.id] as string)}.${quote(HOSTILE_TABLE)}`;
    await engine.raw(
      `CREATE TABLE ${name} (${HOSTILE_COLUMNS.map((c) => `${quote(c)} TEXT`).join(", ")})`,
      [],
    );
    await engine.raw(
      `INSERT INTO ${name} VALUES (${HOSTILE_COLUMNS.map((_, i) => (engine.id === "sqlite" ? "?" : `$${i + 1}`)).join(", ")})`,
      HOSTILE_COLUMNS.map((c) => `value of ${c}`),
    );
  }
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

const compileOn = (engine: Engine, query: StructuredQuery) => {
  const resolved = resolve(query, metadataFor(engine.id));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
};

describe("identifiers", () => {
  it("reads tables and columns with hostile names, quoted exactly as given", async () => {
    for (const engine of engines) {
      const query: StructuredQuery = {
        ...tableQuery(engine.id, "orders"),
        source: { type: "table", schema: SCHEMAS[engine.id], table: HOSTILE_TABLE },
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

  it("refuses a name it cannot write", () => {
    for (const dialect of [postgres, sqlite, duckdb, mysql]) {
      expect(() => dialect.quoteIdentifier("a\u0000b")).toThrow();
    }
    expect(mysql.quoteIdentifier("a`b")).toBe("`a``b`");
    expect(postgres.quoteIdentifier('a"b')).toBe('"a""b"');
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
    for (const [dialect, engine] of [
      [postgres, "postgres"],
      [sqlite, "sqlite"],
      [duckdb, "duckdb"],
      [mysql, "postgres"],
    ] as const) {
      for (const filter of filters) {
        const benign = textWith(dialect, engine, filter, "plain");
        for (const value of HOSTILE_VALUES) {
          const hostile = textWith(dialect, engine, filter, value);
          expect(hostile.text).toBe(benign.text);
          expect(hostile.params).toHaveLength(benign.params.length);
        }
      }
    }
  });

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
        expect({ engine: engine.id, value, rows }).toEqual({
          engine: engine.id,
          value,
          rows: [[0]],
        });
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
      source: { type: "table", schema: "public", table: "orders" },
      stages: [
        {
          joins: [
            {
              alias: "zzjoinalias",
              source: { type: "table", schema: "public", table: "people" },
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
    for (const dialect of [postgres, sqlite, duckdb, mysql]) {
      const text = compile(resolve(query, metadataFrom(relations("postgres"))), dialect, {
        reportTimeZone: "UTC",
        weekStart: 1,
      }).request.text;
      expect(text).not.toMatch(/zz|DROP/);
    }
  });

  it("options outside their closed sets are diagnostics, never text", () => {
    const query = tableQuery("postgres", "orders", {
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
      compile(resolve(query, metadataFrom(relations("postgres"))), postgres, {
        reportTimeZone: "UTC",
        weekStart: 1,
      }),
    ).toThrow(/invalid option/);
  });
});

describe("a resolved query changed after resolving", () => {
  it("cannot smuggle words into the statement", () => {
    const metadata = metadataFrom(relations("postgres"));
    const bucket = resolve(
      tableQuery("postgres", "orders", {
        breakouts: [
          { name: "b", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
        ],
      }),
      metadata,
    );
    const breakout = bucket.stages[0]?.breakouts[0]?.expr;
    if (breakout?.kind === "call") breakout.options = { unit: "month'); DROP TABLE orders; --" };
    expect(() => compile(bucket, postgres, { reportTimeZone: "UTC", weekStart: 1 })).toThrow(
      /no SQL word/,
    );

    const joined = resolve(
      tableQuery("postgres", "orders", {
        joins: [
          {
            alias: "p",
            source: { type: "table", schema: "public", table: "products" },
            strategy: "left",
            on: call("=", [col("product_id"), col("id", { join: "p" })]),
          },
        ],
      }),
      metadata,
    );
    const join = joined.stages[0]?.joins[0];
    if (join) join.strategy = "cross join x; --" as never;
    expect(() => compile(joined, postgres, { reportTimeZone: "UTC", weekStart: 1 })).toThrow(
      /cannot do a/,
    );
  });
});

describe("template tag values", () => {
  it("are bound, never written into the text", () => {
    for (const dialect of [postgres, sqlite, duckdb, mysql]) {
      const query = {
        type: "native" as const,
        version: 1 as const,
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
      const benign = renderNative(query, { a: "x", f: "y" }, dialect, options);
      for (const value of HOSTILE_VALUES) {
        const hostile = renderNative(query, { a: value, f: value }, dialect, options);
        expect(hostile.text).toBe(benign.text);
        expect(hostile.params[0]).toBe(value);
      }
    }
  });
});
