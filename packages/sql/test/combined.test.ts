import type { ColumnDecoding, QueryColumn, QuestionInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { loadedColumns, outputColumns, plan, type QueryPlan, resolve } from "@novi/query";
import { describe, expect } from "vitest";
import { compile, duckdb, type NestedQuestion } from "../src/index.ts";
import { DUCKDB } from "./engines/duckdb.ts";
import { type Engine, forEachEngine, run, tidy, type Value } from "./engines.ts";
import { DATASOURCE, relations } from "./fixtures.ts";

/**
 * A question over several data sources, compiled as the server runs it:
 * each input compiled for its source and run there, loaded where the
 * sources are combined, and the rest compiled over the loaded inputs. Here
 * both sources are the same DuckDB engine, holding the same tables, so the
 * combined answer must equal the answer of the same question asked of one
 * source, value for value. (How each engine's values are kept and loaded
 * exactly is held by the connectors' tests; the whole path, with inputs on
 * other engines, by the server's.)
 */

const CATALOG = "0193a000-0000-7000-8000-0000000000c2";
const NAMES: Record<string, string> = { [DATASOURCE]: "Shop", [CATALOG]: "Catalog" };
const ZONES = { reportTimeZone: "America/New_York", sourceTimeZone: "UTC" };

/** Each source's metadata: its own tables, and the other's by its id. */
function provider(own: string) {
  const tables = relations("duckdb");
  const others = Object.fromEntries(
    Object.keys(NAMES)
      .filter((id) => id !== own)
      .map((id) => [id, { name: NAMES[id] ?? id, tables }]),
  );
  return metadataFrom(tables, {}, others);
}

const table = (name: string, datasourceId?: string) =>
  ({
    type: "table",
    ...(datasourceId !== undefined ? { datasourceId } : {}),
    schema: "main",
    table: name,
  }) as const;

const question = (...stages: Stage[]): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: table("orders"),
  stages,
});

/** The same question with every table of the question's own source: what the combined one must equal. */
function oneSource(query: StructuredQuery): StructuredQuery {
  return JSON.parse(JSON.stringify(query), (key, value) =>
    key === "datasourceId" && value === CATALOG ? undefined : value,
  );
}

const productsOf = (strategy: "left" | "inner" | "right" | "full" = "left") => ({
  alias: "p",
  strategy,
  source: table("products", CATALOG),
  on: call("=", [col("product_id"), col("id", { join: "p" })]),
});

const peopleOf = (strategy: "left" | "inner" = "left") => ({
  alias: "u",
  strategy,
  source: table("people", CATALOG),
  on: call("=", [col("user_id"), col("id", { join: "u" })]),
});

interface Case {
  name: string;
  query: StructuredQuery;
  /** Whether the answer's order is the question's: compared in order; otherwise as a set. */
  ordered: boolean;
  /** Whether the first input keeps its order for the rest (a position column). */
  position?: boolean;
}

const CASES: Case[] = [
  {
    name: "a left join of another source's table, grouped and summed",
    query: question({
      joins: [productsOf("left")],
      breakouts: [{ name: "category", expr: col("category", { join: "p" }) }],
      aggregations: [
        { name: "sum_total", expr: call("sum", [col("total")]) },
        { name: "count", expr: call("count", []) },
      ],
    }),
    ordered: false,
  },
  {
    name: "an inner join with filters on each side, rows sorted",
    query: question({
      joins: [peopleOf("inner")],
      filters: [
        call("=", [col("active", { join: "u" }), lit(true)]),
        call("=", [col("status"), lit("paid")]),
      ],
      fields: [col("id"), col("total"), col("created_at"), col("name", { join: "u" })],
      orderBy: [{ by: col("id"), direction: "asc" }],
    }),
    ordered: true,
  },
  {
    name: "a right and a full join keep the rows without a match",
    query: question({
      joins: [productsOf("right")],
      fields: [col("id"), col("title", { join: "p" }), col("price", { join: "p" })],
      orderBy: [
        { by: col("id", { join: "p" }), direction: "asc" },
        { by: col("id"), direction: "asc" },
      ],
    }),
    ordered: true,
  },
  {
    name: "a full join",
    query: question({
      joins: [productsOf("full")],
      filters: [call("=", [col("status"), lit("paid")])],
      fields: [col("id"), col("status"), col("title", { join: "p" })],
    }),
    ordered: false,
  },
  {
    name: "a join of the question's own source before another's",
    query: question({
      joins: [
        {
          alias: "p",
          strategy: "inner",
          source: table("products"),
          on: call("=", [col("product_id"), col("id", { join: "p" })]),
        },
        {
          alias: "v",
          strategy: "left",
          source: table("vendors", CATALOG),
          on: call("=", [col("vendor_id", { join: "p" }), col("id", { join: "v" })]),
        },
      ],
      breakouts: [{ name: "country", expr: col("country", { join: "v" }) }],
      aggregations: [{ name: "quantity", expr: call("sum", [col("quantity")]) }],
    }),
    ordered: false,
  },
  {
    name: "instants grouped by month in the report's zone, then filtered and sorted",
    query: question(
      {
        joins: [peopleOf("left")],
        breakouts: [
          {
            name: "month",
            expr: call("time-bucket", [col("created_at")], { unit: "month" }),
          },
          { name: "person", expr: col("name", { join: "u" }) },
        ],
        aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      },
      {
        filters: [call(">", [col("sum_total"), lit(5)])],
        orderBy: [
          { by: col("month"), direction: "asc" },
          { by: col("person"), direction: "asc" },
        ],
      },
    ),
    ordered: true,
  },
  {
    name: "a stage after the first keeps the order of a sorted stage before it",
    query: question(
      {
        orderBy: [{ by: col("total"), direction: "desc" }],
        limit: 5,
      },
      {
        joins: [
          {
            alias: "p",
            strategy: "left",
            source: table("products", CATALOG),
            on: call("=", [col("product_id"), col("id", { join: "p" })]),
          },
        ],
        fields: [col("id"), col("total"), col("title", { join: "p" })],
      },
    ),
    ordered: true,
    position: true,
  },
];

/** The decodings of a compiled input, as the server keeps them for loading. */
type Loaded = { table: string; columns: { databaseType: string; time?: ColumnDecoding["time"] }[] };

/**
 * Runs a planned question as the server does, with both sources in
 * `engine`: each input compiled and its rows made a table `i1`, `i2`, …
 * (columns `c0`, … and its position after them), then the rest compiled
 * over them and run.
 */
async function runCombined(
  engine: Engine,
  planned: Extract<QueryPlan, { kind: "combined" }>,
): Promise<{ rows: Value[][]; text: string }> {
  const infos: Record<string, QuestionInfo> = {};
  const nested: Record<string, NestedQuestion> = {};
  const made: string[] = [];
  try {
    for (const [index, input] of planned.inputs.entries()) {
      const resolved = resolve(input.query, provider(input.datasourceId));
      expect(resolved.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const compiled = compile(resolved, engine.dialect, { ...ZONES, weekStart: 1 });
      const name = `i${index + 1}`;
      const position =
        input.position !== null ? `, row_number() OVER () AS c${compiled.columns.length}` : "";
      await engine.raw(
        `CREATE TABLE ${name} AS SELECT *${position} FROM (${compiled.request.text})`,
        compiled.request.params,
      );
      made.push(name);
      const described = await engine.raw(`SELECT column_type FROM (DESCRIBE ${name})`, []);
      const loaded: Loaded = {
        table: name,
        columns: described.map((row, c) => {
          const time = compiled.decoding[c]?.time;
          return { databaseType: String(row[0]), ...(time !== undefined ? { time } : {}) };
        }),
      };
      const columns: QueryColumn[] = outputColumns(resolved);
      if (input.position !== null) {
        columns.push({
          name: input.position,
          displayName: "Position",
          baseType: "integer",
          kind: "raw",
          role: "dimension",
        });
      }
      infos[input.id] = {
        name: input.name,
        columns: loadedColumns(columns, loaded.columns, {
          ...provider(input.datasourceId),
          keyTypes: engine.dialect.keyTypes,
        }),
      };
      nested[input.id] = { type: "input", ...loaded };
    }
    const metadata = { ...metadataFrom([], infos), keyTypes: duckdb.keyTypes };
    for (const [id, rest] of planned.questions) {
      nested[id] = { type: "structured", resolved: resolve(rest, metadata) };
    }
    const rest = resolve(planned.rest, metadata);
    expect(rest.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const compiled = compile(rest, duckdb, { ...ZONES, weekStart: 1, questions: nested });
    const rows = await run(engine, compiled.request, compiled.decoding, ZONES);
    return { rows: tidy(rows), text: compiled.request.text };
  } finally {
    for (const name of made) await engine.raw(`DROP TABLE ${name}`, []);
  }
}

const sorted = (rows: Value[][]) =>
  [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

forEachEngine(
  ({ engines, it }) => {
    describe("a question over several data sources", () => {
      for (const each of CASES) {
        it(`answers as one source does: ${each.name}`, async () => {
          const [engine] = engines;
          if (engine === undefined) return;
          const root = resolve(each.query, provider(DATASOURCE));
          expect(root.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
          const planned = plan(
            { datasourceId: DATASOURCE, root, questions: new Map() },
            { departures: () => duckdb.departures, combining: duckdb.departures },
          );
          if (planned.kind !== "combined") throw new Error("expected a combined plan");
          expect(planned.inputs.map((input) => input.datasourceId)).toContain(CATALOG);
          expect(planned.inputs[0]?.position !== null).toBe(each.position === true);

          const single = oneSource(each.query);
          const compiledOne = compile(resolve(single, provider(DATASOURCE)), engine.dialect, {
            ...ZONES,
            weekStart: 1,
          });
          const expected = tidy(
            await run(engine, compiledOne.request, compiledOne.decoding, ZONES),
          );
          const combined = await runCombined(engine, planned);
          expect(combined.text).toMatch(/"i1" AS/);
          expect(expected.length).toBeGreaterThan(0);
          if (each.ordered) expect(combined.rows).toEqual(expected);
          else expect(sorted(combined.rows)).toEqual(sorted(expected));
        });
      }

      it("is never compiled as one statement", () => {
        const [engine] = engines;
        if (engine === undefined) return;
        const root = resolve(CASES[0]?.query ?? question({}), provider(DATASOURCE));
        let refused: unknown;
        try {
          compile(root, engine.dialect, { ...ZONES, weekStart: 1 });
        } catch (error) {
          refused = error;
        }
        expect(isNoviError(refused) && refused.code).toBe("internal");
      });

      it("reads an input only from a table named as inputs are, with the columns it was loaded with", () => {
        const input = question({ fields: [col("id"), col("total")] });
        const columns = outputColumns(resolve(input, provider(DATASOURCE)));
        const rest: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: "input:1" },
          stages: [{}],
        };
        const resolved = resolve(
          rest,
          metadataFrom([], { "input:1": { name: "Orders", columns } }),
        );
        const loaded = [{ databaseType: "BIGINT" }, { databaseType: "DECIMAL(18, 2)" }];
        const compileWith = (table: string, given = loaded) =>
          compile(resolved, duckdb, {
            ...ZONES,
            weekStart: 1,
            questions: { "input:1": { type: "input", table, columns: given } },
          });
        expect(compileWith("i1").request.text).toMatch(/FROM "i1" AS \w+/);
        for (const name of ['i1"; DROP TABLE orders; --', "orders", "i0", "i", "I1", "i12345"]) {
          expect(() => compileWith(name), name).toThrow(/not loaded as its statement reads it/);
        }
        expect(() => compileWith("i1", loaded.slice(0, 1))).toThrow(
          /not loaded as its statement reads it/,
        );
      });
    });
  },
  { of: [DUCKDB] },
);
