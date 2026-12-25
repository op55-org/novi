import type { RelationInfo, Stage } from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, type Dialect, postgres, tryCompile } from "../src/index.ts";
import { UUIDS } from "./engines/common.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { forEachDialect, forEachEngine, run } from "./engines.ts";
import { nativeTable, relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { expectNested } from "./nested-arrays.ts";
import { createJoined, joinedRelations, joinQuery } from "./stored-doubles.ts";
import { byId, compileFor, info, text, tableQuery as textQuery } from "./text-columns.ts";
import { summary, WRITTEN } from "./written-sql.ts";

/**
 * What must hold in PostgreSQL statements themselves, as written. What the
 * SQL means is held by the suites every engine runs.
 */

describe("PostgreSQL statements", () => {
  it("quote a name with double quotes, doubling one inside it", () => {
    expect(postgres.quoteIdentifier('a"b')).toBe('"a""b"');
  });

  it("keep a limited question's rows in the first select, read in the order of the table's key", () => {
    const doubling = Array.from({ length: 4 }, (_, step) => ({
      name: `c${step}`,
      expr: step === 0 ? col("total") : call("+", [custom(`c${step - 1}`), custom(`c${step - 1}`)]),
    }));
    const { text } = compile(
      resolve(
        tableQuery("postgres", "orders", {
          custom: doubling,
          filters: [call("not-null", [col("total")])],
          fields: [col("id"), custom("c3")],
          limit: 3,
        }),
        metadataFrom(relations("postgres")),
      ),
      postgres,
      { reportTimeZone: "UTC", weekStart: 1 },
    ).request;
    // Any three rows (the question has no sort), in the order the table is
    // read in for nothing: its key. The selects after it compute the chain's
    // levels for those rows.
    expect(text.slice(text.indexOf('FROM "public"."orders"'))).toMatch(
      /^FROM "public"\."orders" AS t0\nWHERE [^\n]*\nORDER BY t0\."id" ASC\nLIMIT 3\)/,
    );
    expect(text.split("OFFSET 0)").length - 1).toBe(3);
  });
});

const where = (dialect: Dialect, type: string, operator: "=" | "<") =>
  compileFor(
    dialect,
    [{ schema: "shop", name: "texts", displayName: "texts", columns: [info("v", "string", type)] }],
    textQuery("shop", "texts", {
      filters: [call(operator, [col("v"), lit("n")])],
      fields: [col("v")],
      orderBy: [{ by: col("v"), direction: "asc" }],
    }),
  ).text;

describe("PostgreSQL's text types", () => {
  it("leaves PostgreSQL's text types as they are and reads citext as text", () => {
    for (const type of ["text", "character varying(20)", "character varying", '"char"', "name"]) {
      expect(where(postgres, type, "<")).toContain('(t0."v" < ');
    }
    expect(where(postgres, "citext", "<")).toContain('(CAST(t0."v" AS text) < ');
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("a foreign key stored as a UUID", () => {
      it("joins on the stored columns", async () => {
        for (const on of engines) {
          const [ada, nobody] = [UUIDS[1] as string, UUIDS[0] as string];
          await on.create(
            "owners",
            [
              ["id", "uuid"],
              ["name", "text"],
            ],
            [[ada, "Ada"]],
          );
          await on.create(
            "pets",
            [
              ["id", "integer"],
              ["owner_id", "uuid"],
            ],
            [
              [1, ada],
              [2, nobody],
            ],
          );
          const schema = schemaOf(on.id);
          const owners: RelationInfo = {
            schema,
            name: "owners",
            displayName: "owners",
            columns: [
              { ...info("id", "string", "uuid"), primaryKey: true },
              info("name", "string", "text"),
            ],
          };
          const pets: RelationInfo = {
            schema,
            name: "pets",
            displayName: "pets",
            columns: [
              info("id", "integer", "integer"),
              {
                ...info("owner_id", "string", "uuid"),
                foreignKey: { schema, table: "owners", column: "id" },
              },
            ],
          };
          const request = compileFor(
            on.dialect,
            [owners, pets],
            textQuery(schema, "pets", {
              fields: [col("id"), col("name", { via: ["owner_id"] })],
              orderBy: [byId],
            }),
          );
          expect(request.text).toMatch(/ON t0\."owner_id" = t\d+\."id"/);
          const result = await on.raw(request.text, request.params, request.kinds);
          expect({ engine: on.name, rows: result.map((row) => row.map(text)) }).toEqual({
            engine: on.name,
            rows: [
              ["1", "Ada"],
              ["2", null],
            ],
          });
        }
      });
    });
  },
  { of: [POSTGRES] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("a join on two stored doubles", () => {
      beforeAll(async () => {
        for (const engine of engines) {
          await createJoined(engine);
          await engine.raw(`CREATE INDEX dim_x ON ${nativeTable(engine, "dim")} (x)`, []);
          await engine.raw(`CREATE INDEX facts_x ON ${nativeTable(engine, "facts")} (x)`, []);
          await engine.raw("ANALYZE", []);
        }
      });

      it("compares the columns as stored, which an index's order serves", async () => {
        for (const engine of engines) {
          const { text, params } = compile(
            resolve(joinQuery(engine), metadataFrom(joinedRelations(engine)), {
              keyTypes: engine.dialect.keyTypes,
            }),
            engine.dialect,
            { reportTimeZone: "UTC", weekStart: 1 },
          ).request;
          const plan = (await engine.raw(`EXPLAIN ${text}`, params))
            .map((row) => String(row[0]))
            .join("\n");
          expect(plan).toMatch(/Cond: \(t\d\.x = t\d\.x\)/);
        }
      });
    });
  },
  { of: [POSTGRES] },
);

forEachEngine(
  ({ engines, it, descriptor: { schema } }) => {
    describe("a limited summary by a time as it is kept", () => {
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
      const day = (n: number) => `2024-01-0${n}`;
      const FAR = "290000-01-01";
      /** The times of each table: which of them show blank, and where a limit can fall among them. */
      const tables = {
        all: [
          day(1),
          day(1),
          day(2),
          day(3),
          "infinity",
          "-infinity",
          "-infinity",
          FAR,
          null,
          null,
        ],
        nulls: [day(1), day(2), day(2), day(3), null, null],
        first: [day(1), day(2), "-infinity", "-infinity"],
        last: [day(1), day(2), "infinity", FAR, "infinity"],
        blank: ["infinity", "-infinity", null],
        read: [day(1), day(2), day(3)],
      };
      const types = [
        ["timestamptz", "datetime", "instant"],
        ["timestamp", "datetime", "local"],
        ["date", "date", "date"],
      ] as const;
      const columns = types.map(([type, base, storage]) => ({
        ...info(`a_${type}`, base, type),
        temporalStorage: storage,
      }));
      const table = (name: string) => ({
        schema,
        name,
        displayName: name,
        columns: [info("id", "integer", "integer"), ...columns],
      });
      const metadata = metadataFrom([...Object.keys(tables), "many"].map(table));
      const kept = [["id", "integer"], ...types.map(([type]) => [`a_${type}`, type])] as [
        string,
        string,
      ][];
      const ask = (name: string, stages: Stage[], options: { maxRows?: number; offset?: number }) =>
        compile(resolve(tableQuery("postgres", name, ...stages), metadata), postgres, {
          ...zones,
          weekStart: 1,
          ...options,
        });
      const by = (column: string, more: Partial<Stage> = {}): Stage => ({
        breakouts: [{ name: "at", expr: col(column) }],
        aggregations: [
          { name: "n", expr: call("count", []) },
          // Groups of groups cannot make this one.
          { name: "mean", expr: call("avg", [col("id")]) },
        ],
        ...more,
      });

      beforeAll(async () => {
        for (const engine of engines) {
          for (const [name, times] of Object.entries(tables)) {
            await engine.create(
              name,
              kept,
              times.map((at, index) => [index + 1, ...types.map(() => at)]),
            );
          }
          const many = nativeTable(engine, "many");
          await engine.raw(
            `CREATE TABLE ${many} AS SELECT n AS id, ${types
              .map(
                ([type]) =>
                  `CAST(TIMESTAMP '2020-01-01' + n * INTERVAL '1 day' AS ${type}) AS a_${type}`,
              )
              .join(", ")} FROM generate_series(1, 20000) AS n`,
            [],
          );
          await engine.raw(
            `INSERT INTO ${many} SELECT 0, blank, blank, blank FROM (VALUES ('infinity'), ('-infinity'), (NULL)) AS v (blank)`.replace(
              "blank, blank, blank",
              types.map(([type]) => `CAST(blank AS ${type})`).join(", "),
            ),
            [],
          );
          for (const [type] of types) await engine.raw(`CREATE INDEX ON ${many} (a_${type})`, []);
          await engine.raw(`ANALYZE ${many}`, []);
        }
      });

      it("answers the first groups of the whole, the blank one last and complete", async () => {
        for (const engine of engines) {
          for (const [name, times] of Object.entries(tables)) {
            const rows = times.map((at, index) => ({
              id: index + 1,
              at: at?.startsWith("2024") ? Date.parse(at) : null,
            }));
            const summary = (from: typeof rows) =>
              [...new Set(from.map(({ at }) => at))]
                .sort((a, b) => (a === null ? 1 : b === null ? -1 : a - b))
                .map((at) => {
                  const ids = from.filter((row) => row.at === at).map(({ id }) => id);
                  return [at, ids.length, ids.reduce((sum, id) => sum + id, 0) / ids.length];
                });
            const later = call(">", [col("id"), lit(1)]);
            for (const [type] of types) {
              const column = `a_${type}`;
              const read = async (
                stages: Stage[],
                options: { maxRows?: number; offset?: number } = {},
              ) => {
                const { request, decoding } = ask(name, stages, options);
                return run(engine, request, decoding, zones);
              };
              for (let limit = 1; limit <= 6; limit++) {
                const label = `${engine.name} ${name} ${type}, first ${limit}`;
                const whole = summary(rows);
                expect
                  .soft(await read([by(column, { limit })]), label)
                  .toEqual(whole.slice(0, limit));
                expect
                  .soft(
                    await read([by(column)], { maxRows: limit, offset: 1 }),
                    `${label} after one`,
                  )
                  .toEqual(whole.slice(1, 1 + limit));
                expect
                  .soft(await read([by(column, { limit, filters: [later] })]), `${label}, narrowed`)
                  .toEqual(summary(rows.slice(1)).slice(0, limit));
                const [counted] = await read([
                  by(column, { limit }),
                  { aggregations: [{ name: "rows", expr: call("sum", [col("n")]) }] },
                ]);
                expect
                  .soft(Number(counted?.[0]), `${label}, a step later`)
                  .toBe(whole.slice(0, limit).reduce((sum, row) => sum + Number(row[1]), 0));
              }
            }
          }
        }
      }, 60_000);

      it("stops reading at its limit, by the column's index", async () => {
        interface Node {
          "Node Type": string;
          "Relation Name"?: string;
          "Actual Rows": number;
          "Actual Loops": number;
          Plans?: Node[];
        }
        const scans = (node: Node): Node[] => [
          ...(node["Relation Name"] === "many" ? [node] : []),
          ...(node.Plans ?? []).flatMap(scans),
        ];
        for (const engine of engines) {
          for (const [type] of types) {
            const label = `${engine.name} ${type}`;
            const { text, params } = ask("many", [by(`a_${type}`)], { maxRows: 2 }).request;
            const [answer] = await engine.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
            const plan = answer?.[0];
            const [explained] = (typeof plan === "string" ? JSON.parse(plan) : plan) as [
              { Plan: Node },
            ];
            const read = scans(explained.Plan);
            expect(read.length, label).toBeGreaterThan(0);
            expect(
              read.filter((node) => node["Node Type"] === "Seq Scan"),
              label,
            ).toEqual([]);
            const rows = read.reduce((sum, n) => sum + n["Actual Rows"] * n["Actual Loops"], 0);
            expect(rows, label).toBeLessThan(10);
          }
        }
      });
    });
  },
  { of: [POSTGRES] },
);

describe("PostgreSQL's exact numbers", () => {
  it("are bound as written", () => {
    expectBinding(postgres, [["99999999999999999999999999999999999999", "bound"]]);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("nested arrays", () => {
      it("answer as the engine answers the text as written, never read as an optional clause", async () => {
        for (const engine of engines) await expectNested(engine, ["literal"]);
      });
    });
  },
  { of: [POSTGRES] },
);

forEachDialect(
  () => {
    describe("PostgreSQL's SQL, as text", () => {
      const metadata = metadataFrom(relations("postgres"));
      it("writes a summary", () => {
        const compiled = compile(
          resolve(summary("postgres", "public"), metadata),
          postgres,
          WRITTEN,
        );
        expect(compiled.request.text).toBe(
          [
            'SELECT DATE_TRUNC(\'month\', (t0."created_at" AT TIME ZONE CAST($1 AS text))) AS c0, t1."category" AS c1, SUM(t0."total") AS c2',
            'FROM "public"."orders" AS t0',
            `LEFT JOIN "public"."products" AS t1 ON (t0."product_id" = t1."id" AND CASE WHEN pg_catalog.pg_typeof((NULL::"public"."orders")."product_id") IN ('pg_catalog.int2'::regtype, 'pg_catalog.int4'::regtype, 'pg_catalog.int8'::regtype) AND pg_catalog.pg_typeof(t1."id") IN ('pg_catalog.int2'::regtype, 'pg_catalog.int4'::regtype, 'pg_catalog.int8'::regtype) THEN t1."id" IS NOT NULL ELSE FALSE END)`,
            'WHERE (t0."status" = CAST($2 AS text)) AND (((t0."created_at" >= CAST($3 AS timestamptz)) AND (ISFINITE(t0."created_at") AND t0."created_at" < (CAST($4 AS timestamp) AT TIME ZONE \'UTC\'))))',
            "GROUP BY 1, 2",
            // Groups that tie on the sum are told apart by the groupings.
            "ORDER BY c2 DESC NULLS LAST, c0 ASC NULLS LAST, c1 ASC NULLS LAST",
            "LIMIT 10",
          ].join("\n"),
        );
        expect(compiled.request.params).toEqual([
          "America/New_York",
          "paid",
          "2026-01-01T05:00:00.000Z",
          "275760-09-13T00:00:00.001",
        ]);
        // What each value stands for, as the compiler knew it, for engines with typed parameters.
        expect(compiled.request.kinds).toEqual(["zone", "text", "instant", "local"]);
        expect(compiled.decoding).toEqual([
          { baseType: "datetime", time: "report-local" },
          { baseType: "string" },
          { baseType: "decimal" },
        ]);
        expect(compiled.columns.map((column) => column.name)).toEqual([
          "created_at_month",
          "category",
          "sum_total",
        ]);
      });

      it("counts and groups a time by whether it shows, and not again after a filter on it", () => {
        const at = col("created_at");
        const n = { name: "n", expr: call("count", []) };
        const shows = (column: string) =>
          `(ISFINITE(${column}) AND ${column} < (CAST($1 AS timestamp) AT TIME ZONE 'UTC'))`;
        const statement = (stage: Stage) =>
          compile(resolve(tableQuery("postgres", "orders", stage), metadata), postgres, {
            reportTimeZone: "UTC",
            weekStart: 1,
          }).request.text.split("\n");
        const from = 'FROM "public"."orders" AS t0';
        const order = "ORDER BY c0 ASC NULLS LAST";
        expect(statement({ aggregations: [{ name: "n", expr: call("count", [at]) }] })).toEqual([
          `SELECT COUNT(CASE WHEN ${shows('t0."created_at"')} THEN t0."created_at" END) AS c0`,
          from,
        ]);
        // By the column itself: grouped as stored, which its index serves, then each group once.
        expect(statement({ breakouts: [{ name: "at", expr: at }], aggregations: [n] })).toEqual([
          `SELECT CASE WHEN ${shows("g1.k0")} THEN g1.k0 END AS c0, SUM(g1.k1) AS c1`,
          'FROM (SELECT t0."created_at" AS k0, COUNT(*) AS k1',
          from,
          "GROUP BY 1) AS g1",
          "GROUP BY 1",
          order,
        ]);
        expect(
          statement({
            breakouts: [{ name: "at", expr: call("time-bucket", [at], { unit: "month" }) }],
            aggregations: [n],
          }),
        ).toEqual([
          `SELECT CASE WHEN ${shows('t0."created_at"')} THEN DATE_TRUNC('month', (t0."created_at" AT TIME ZONE CAST($2 AS text))) END AS c0, COUNT(*) AS c1`,
          from,
          "GROUP BY 1",
          order,
        ]);
        // With a limit it is grouped once, as far as its index has to be read. The rows of
        // blank times are read again only where those reached are not known to be all.
        const missing = "(SELECT COUNT(*) - COUNT(k0) > 1 AND COUNT(k0) < 5 FROM g2)";
        expect(
          statement({ breakouts: [{ name: "at", expr: at }], aggregations: [n], limit: 5 }),
        ).toEqual([
          "SELECT g3.k0 AS c0, g3.k1 AS c1",
          `FROM (WITH g2 AS (SELECT CASE WHEN ${shows("k0")} THEN k0 END AS k0, k1`,
          'FROM (SELECT t0."created_at" AS k0, COUNT(*) AS k1',
          from,
          "GROUP BY 1",
          "ORDER BY k0 ASC NULLS LAST",
          "LIMIT 6) AS g1)",
          "SELECT k0, k1 FROM g2",
          `WHERE k0 IS NOT NULL OR NOT ${missing}`,
          "UNION ALL",
          `(SELECT CASE WHEN ${shows('t0."created_at"')} THEN t0."created_at" END AS k0, COUNT(*) AS k1`,
          from,
          `WHERE (t0."created_at" IS NULL OR t0."created_at" = '-infinity' OR t0."created_at" >= (CAST($1 AS timestamp) AT TIME ZONE 'UTC')) AND ${missing}`,
          "GROUP BY 1)) AS g3",
          order,
          "LIMIT 5",
        ]);
        const range = call("time-range", [
          at,
          lit("2026-01-01", "date"),
          lit("2026-02-01", "date"),
        ]);
        expect(
          statement({ filters: [range], breakouts: [{ name: "at", expr: at }], aggregations: [n] }),
        ).toEqual([
          'SELECT t0."created_at" AS c0, COUNT(*) AS c1',
          from,
          'WHERE ((t0."created_at" >= CAST($1 AS timestamptz)) AND (t0."created_at" < CAST($2 AS timestamptz)))',
          "GROUP BY 1",
          order,
        ]);
      });

      it("writes a row limit as a checked whole number and every value as a parameter", () => {
        const query = tableQuery("postgres", "orders", {
          filters: [call("=", [col("total"), lit(12.5)]), call("=", [col("quantity"), lit(3)])],
          limit: 7,
        });
        const compiled = compile(resolve(query, metadata), postgres, {
          reportTimeZone: "UTC",
          weekStart: 1,
        });
        expect(compiled.request.text).toContain("CAST($1 AS numeric)");
        expect(compiled.request.text).toContain("CAST($2 AS bigint)");
        expect(compiled.request.text.endsWith("LIMIT 7")).toBe(true);
        expect(compiled.request.params).toEqual([12.5, 3]);
        expect(() =>
          compile(resolve(query, metadata), postgres, {
            reportTimeZone: "UTC",
            weekStart: 1,
            maxRows: 1.5,
          }),
        ).toThrow();
      });

      it("splits long lists past the dialect's longest", () => {
        const small: Dialect = { ...postgres, maxInList: 2 };
        const query = tableQuery("postgres", "orders", {
          filters: [call("in", [col("id"), lit(1), lit(2), lit(3)])],
        });
        const text = compile(resolve(query, metadata), small, {
          reportTimeZone: "UTC",
          weekStart: 1,
        }).request.text;
        expect(text).toContain(
          'WHERE (t0."id" IN (CAST($1 AS bigint), CAST($2 AS bigint)) OR t0."id" IN (CAST($3 AS bigint)))',
        );
      });
      it("refuses more values than it binds", () => {
        const values = Array.from({ length: 70_000 }, (_, index) => lit(index));
        const query = tableQuery("postgres", "orders", {
          filters: [call("in", [col("id"), ...values])],
        });
        const result = tryCompile(resolve(query, metadata), postgres, {
          reportTimeZone: "UTC",
          weekStart: 1,
        });
        expect(result.ok === false && result.diagnostics[0]?.message).toMatch(
          /uses 70000 values, more than PostgreSQL accepts/,
        );
      });

      it("maps its errors to Novi's codes without exposing their text", () => {
        expect(
          postgres.mapError({
            code: "57014",
            message: "canceling statement due to statement timeout",
          }).code,
        ).toBe("query-timeout");
        expect(postgres.mapError({ code: "08006", message: "connection failure" }).code).toBe(
          "datasource-unavailable",
        );
        expect(
          postgres.mapError({ code: "42P01", message: 'relation "x" does not exist' }),
        ).toMatchObject({
          code: "query-failed",
          message: "The database could not run this query.",
        });
      });
    });
  },
  { of: [POSTGRES] },
);
