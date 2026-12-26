import type { Expr, RelationInfo, Stage } from "@novi/core";
import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { outputColumns, resolve } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, type Dialect, postgres, tryCompile } from "../src/index.ts";
import { UUIDS } from "./engines/common.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { forEachDialect, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, nativeTable, relations, schemaOf, tableQuery } from "./fixtures.ts";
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
        columns: [info("id", "integer", "integer"), info("k", "integer", "integer"), ...columns],
      });
      const metadata = metadataFrom(
        [...Object.keys(tables), "beside", "tied", "many", "edge", "later"].map(table),
      );
      const kept = [
        ["id", "integer"],
        ["k", "integer"],
        ...types.map(([type]) => [`a_${type}`, type]),
      ] as [string, string][];
      const ask = (name: string, stages: Stage[], options: { maxRows?: number; offset?: number }) =>
        compile(resolve(tableQuery("postgres", name, ...stages), metadata), postgres, {
          ...zones,
          weekStart: 1,
          ...options,
        });
      const sources = ["a table", "a saved question", "a question in SQL"] as const;
      /** Steps over `name` itself, or over a question that gives its rows. */
      const askOver = (
        source: (typeof sources)[number],
        name: string,
        steps: Stage | Stage[],
        options: { maxRows?: number; offset?: number },
      ) => {
        const stages = [steps].flat();
        if (source === "a table") return ask(name, stages, options);
        const fields = kept.map(([column]) => col(column));
        const rows = resolve(tableQuery("postgres", name, { fields }), metadata);
        const reported = [info("id", "integer", "int4"), info("k", "integer", "int4"), ...columns];
        const written = reported.map((column) => ({
          name: column.name,
          displayName: column.name,
          baseType: column.baseType,
          databaseType: column.databaseType ?? undefined,
          kind: "raw" as const,
          role: "dimension" as const,
        }));
        const saved = source === "a saved question";
        const text = `SELECT ${kept.map(([column]) => column).join(", ")} FROM ${schema}.${name}`;
        const query = {
          ...tableQuery("postgres", name, ...stages),
          source: { type: "question" as const, questionId: "rows" },
        };
        const asked = resolve(
          query,
          metadataFrom([], {
            rows: { name: "Rows", columns: saved ? outputColumns(rows) : written },
          }),
        );
        return compile(asked, postgres, {
          ...zones,
          weekStart: 1,
          questions: {
            rows: saved
              ? { type: "structured", resolved: rows }
              : {
                  type: "native",
                  query: {
                    type: "native",
                    version: 1,
                    language: "sql",
                    datasourceId: DATASOURCE,
                    text,
                    tags: [],
                  },
                  values: {},
                },
          },
          ...options,
        });
      };
      /** Times beside a second key, blank ones among them in every place. */
      const beside = [
        [1, day(1), day(2)],
        [2, day(1), "infinity"],
        [1, "-infinity", day(1)],
        [1, "-infinity", null],
        [2, "-infinity", day(1)],
        [1, null, day(1)],
        [1, day(2), "-infinity"],
        [1, day(2), null],
        [2, day(2), day(1)],
        [null, day(1), day(2)],
        [null, "infinity", "infinity"],
        [2, FAR, "-infinity"],
        [1, day(1), day(2)],
        [3, day(3), day(3)],
      ] as const;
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
              times.map((at, index) => [index + 1, 1, ...types.map(() => at)]),
            );
          }
          await engine.create(
            "beside",
            kept,
            beside.map(([k, at, until], index) => [index + 1, k, at, until, at]),
          );
          const many = nativeTable(engine, "many");
          await engine.raw(
            `CREATE TABLE ${many} AS SELECT n AS id, n % 7 AS k, ${types
              .map(
                ([type]) =>
                  `CAST(TIMESTAMP '2020-01-01' + n * INTERVAL '1 day' AS ${type}) AS a_${type}`,
              )
              .join(", ")} FROM generate_series(1, 20000) AS n`,
            [],
          );
          await engine.raw(
            `INSERT INTO ${many} SELECT 0, 7, blank, blank, blank FROM (VALUES ('infinity'), ('-infinity'), (NULL)) AS v (blank)`.replace(
              "blank, blank, blank",
              types.map(([type]) => `CAST(blank AS ${type})`).join(", "),
            ),
            [],
          );
          for (const [type] of types) {
            await engine.raw(`CREATE INDEX ON ${many} (a_${type})`, []);
            await engine.raw(`CREATE INDEX ON ${many} (k, a_${type})`, []);
            await engine.raw(`CREATE INDEX ON ${many} (k, a_${type} DESC NULLS LAST)`, []);
          }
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

      const [AT, UNTIL] = ["a_timestamptz", "a_timestamp"];
      const first = (name: string, direction: "asc" | "desc" = "asc") => ({
        by: { type: "output" as const, name },
        direction,
      });
      const keyed = (keys: string[], orderBy: Stage["orderBy"], measure?: "ratio"): Stage => ({
        breakouts: keys.map((name) => ({ name, expr: col(name) })),
        aggregations:
          measure === undefined
            ? by(AT).aggregations
            : [{ name: "r", expr: call("/", [call("sum", [col("id")]), call("count", [])]) }],
        ...(orderBy === undefined ? {} : { orderBy }),
      });

      it("answers the first groups by several keys, over a table and over a question", async () => {
        const at = (time: string | null) =>
          time?.startsWith("2024") ? Date.parse(`${time}T00:00:00Z`) : null;
        const rows = beside.map(([k, from, until], index) => ({
          id: index + 1,
          k,
          [AT]: at(from),
          [UNTIL]: at(until),
        }));
        for (const [keys, orderBy] of [
          [[AT, "k"], undefined],
          [["k", AT], undefined],
          [["k", AT], [first(AT)]],
          [
            [AT, "k"],
            [first(AT, "desc"), first("k", "desc")],
          ],
          [[AT, UNTIL], undefined],
          [["k", UNTIL, AT], [first(UNTIL, "desc")]],
        ] as const) {
          const names = [...keys] as ("k" | typeof AT)[];
          const sorts = [
            ...(orderBy ?? []).map((each) => [each.by.name, each.direction] as const),
            ...names.map((name) => [name, "asc"] as const),
          ];
          const groups = new Map<string, typeof rows>();
          for (const row of rows) {
            const key = JSON.stringify(names.map((name) => row[name]));
            groups.set(key, [...(groups.get(key) ?? []), row]);
          }
          const compare = (one: (typeof rows)[number], two: (typeof rows)[number]) => {
            for (const [name, direction] of sorts) {
              const [a, b] = [one[name as "k"], two[name as "k"]];
              if (a === b) continue;
              if (a === null || b === null) return a === null ? 1 : -1;
              return direction === "asc" ? a - b : b - a;
            }
            return 0;
          };
          const whole = [...groups.values()]
            .sort(([a], [b]) => compare(a as (typeof rows)[number], b as (typeof rows)[number]))
            .map((group) => [
              ...names.map((name) => group[0]?.[name]),
              group.length,
              group.reduce((sum, { id }) => sum + id, 0) / group.length,
            ]);
          for (const engine of engines) {
            for (const source of sources) {
              for (let limit = 1; limit <= whole.length + 1; limit++) {
                for (const offset of [0, 2]) {
                  const stage = keyed([...keys], orderBy && [...orderBy]);
                  const { request, decoding } = askOver(source, "beside", stage, {
                    maxRows: limit,
                    offset,
                  });
                  const found = await run(engine, request, decoding, zones);
                  expect
                    .soft(
                      found.map((row) =>
                        row.map((value) => (value === null ? null : Number(value))),
                      ),
                      `${engine.name}, ${source}, by ${sorts.join(" ")}, ${limit} after ${offset}`,
                    )
                    .toEqual(whole.slice(offset, offset + limit));
                }
              }
            }
          }
        }
      }, 60_000);

      it("reads a question in SQL once more, whole, and one a limit narrowed only once", () => {
        const text = (source: (typeof sources)[number]) =>
          askOver(source, "many", keyed([AT, "k"], undefined), { maxRows: 5 }).request.text;
        // Its text may take other rows each time, so what is read again is read in one part.
        expect(text("a question in SQL").match(/FROM n1 AS t0(\nWHERE .*)?/g)).toEqual([
          "FROM n1 AS t0",
          "FROM n1 AS t0\nWHERE NOT (SELECT whole FROM g4)",
        ]);
        expect(text("a question in SQL")).toMatch(/^WITH n1 AS NOT MATERIALIZED \(SELECT /);
        expect(text("a table").match(/FROM "?\w+"?\."many" AS t0/g)).toHaveLength(3);
        const narrowed = ask(
          "many",
          [{ fields: [col("id"), col(AT)], limit: 9 }, by(AT, { limit: 5 })],
          {},
        );
        expect(narrowed.request.text.match(/\."many" AS t0/g)).toHaveLength(1);
      });

      /** Later steps over `step`, saved as a question of its own. */
      const askSaved = (
        name: string,
        step: Stage,
        later: Stage,
        options: { maxRows?: number; offset?: number },
      ) => {
        const saved = resolve(tableQuery("postgres", name, step), metadata);
        const query = {
          ...tableQuery("postgres", name, later),
          source: { type: "question" as const, questionId: "summary" },
        };
        const columns = outputColumns(saved);
        return compile(
          resolve(query, metadataFrom([], { summary: { name: "Summary", columns } })),
          postgres,
          {
            ...zones,
            weekStart: 1,
            questions: { summary: { type: "structured", resolved: saved } },
            ...options,
          },
        );
      };
      const n = { name: "n", expr: call("count", []) };
      const counted = (keys: string[], orderBy?: Stage["orderBy"]): Stage => ({
        ...keyed(keys, orderBy),
        aggregations: [n],
      });
      const more = (than: number) => call(">", [col("n"), lit(than)]);
      const again = (name: string, expr: Expr = col(name)): Stage => ({
        breakouts: [{ name, expr }],
        aggregations: [
          { name: "groups", expr: call("count", []) },
          { name: "m", expr: call("max", [col("n")]) },
        ],
      });
      const part = (column: string, name: string) =>
        call("time-part", [col(column)], { part: name });
      /** A step that passes on one value computed from the groups. */
      const computed = (expr: Expr, more: Partial<Stage> = {}): Stage => ({
        custom: [{ name: "x", expr }],
        fields: [col(AT), { type: "custom", name: "x" }],
        ...more,
      });
      it("answers the first rows of a step after a summary, over a table and over a question", async () => {
        for (const engine of engines) {
          for (const [form, steps] of [
            ["more than one", [counted([AT, "k"]), { filters: [more(1)] }]],
            ["one", [counted(["k", AT]), { filters: [call("<", [col("n"), lit(2)])] }]],
            ["from the last", [counted([AT, "k"], [first(AT, "desc")]), { filters: [more(1)] }]],
            ["those missing", [counted(["k", AT]), { filters: [call("is-null", [col(AT)])] }]],
            ["the time left out", [counted(["k", AT]), { fields: [col("k"), col("n")] }]],
            ["by the time again", [counted([AT, "k"]), again(AT)]],
            ["by the time again, some", [counted([AT, "k"]), { ...again(AT), filters: [more(1)] }]],
            ["by the other key", [counted(["k", AT]), again("k")]],
            ["by one of two", [counted([AT, UNTIL]), again(AT)]],
            // The first is blank in its second time alone, so it stays before the other.
            [
              "by two times",
              [
                {
                  ...counted([AT, UNTIL]),
                  filters: [call("in", [col("id"), lit(7), lit(14)])],
                },
                { filters: [more(0)] },
              ],
            ],
            ["twice more", [counted([AT, "k"]), { filters: [more(0)] }, again(AT)]],
          ] as [string, Stage[]][]) {
            for (const source of sources) {
              const read = async (options: { maxRows?: number; offset?: number }) => {
                const { request, decoding } = askOver(source, "beside", steps, options);
                return { text: request.text, rows: await run(engine, request, decoding, zones) };
              };
              const { rows: whole } = await read({});
              expect(whole.length, form).toBeGreaterThan(0);
              for (let limit = 1; limit <= whole.length + 1; limit++) {
                for (const offset of [0, 2]) {
                  const { text, rows } = await read({ maxRows: limit, offset });
                  const label = `${engine.name}, ${source}, ${form}, ${limit} after ${offset}`;
                  expect.soft(text, label).toContain(" AS whole FROM ");
                  expect.soft(rows, label).toEqual(whole.slice(offset, offset + limit));
                }
              }
            }
          }
          // Both kinds of blank and a missing time are one group of three.
          const { request, decoding } = ask("blank", [counted([AT]), { filters: [more(2)] }], {
            maxRows: 1,
          });
          expect(await run(engine, request, decoding, zones)).toEqual([[null, 3]]);
        }
      }, 60_000);

      it("answers as elsewhere where a later step computes with a time, or for a row its filter drops", async () => {
        const [once, twice, late] = [{ filters: [more(1)] }, [day(1), day(1)], "290000-12-01"];
        const year = Date.parse(day(1));
        for (const [form, times, steps, answer] of [
          // No year is in an infinite time, and its group is one the filter drops.
          [
            "the year of those counted twice",
            [...twice, "infinity"],
            [
              counted([AT]),
              { ...counted([]), breakouts: [{ name: "y", expr: part(AT, "year") }], ...once },
            ],
            [[2024, 1]],
          ],
          [
            "the year of another time of theirs",
            [...twice, "infinity"],
            [
              {
                ...counted([AT]),
                aggregations: [n, { name: "last", expr: call("max", [col(UNTIL)]) }],
              },
              computed(part("last", "year"), once),
            ],
            [[year, 2024]],
          ],
          [
            "a step after the filter",
            [...twice, "infinity"],
            [
              {
                ...counted([AT]),
                aggregations: [n, { name: "last", expr: call("max", [col(UNTIL)]) }],
              },
              once,
              computed(part("last", "year")),
            ],
            [[year, 2024]],
          ],
          // The product is past the widest whole number for the row the filter drops.
          [
            "a product of those counted twice",
            [...twice, "infinity"],
            [
              {
                ...counted([AT]),
                aggregations: [n, { name: "m", expr: call("max", [col("id")]) }],
              },
              computed(call("*", [call("*", [col("m"), col("m")]), col("m")]), once),
            ],
            [[year, 8]],
          ],
          // The month of a time that shows blank is missing, which is made the first of them.
          [
            "a month in place of a missing one",
            [day(1), "2024-02-01", late],
            [
              counted([AT]),
              {
                ...counted([]),
                breakouts: [
                  { name: "m", expr: call("coalesce", [part(AT, "month-of-year"), lit(0)]) },
                ],
              },
            ],
            [
              [0, 1],
              [1, 1],
              [2, 1],
            ],
          ],
          [
            "sorted by a time in place of a missing one",
            [day(2), late],
            [
              counted([AT]),
              {
                orderBy: [
                  { by: call("coalesce", [col(AT), lit(day(1), "datetime")]), direction: "asc" },
                ],
              },
            ],
            [
              [null, 1],
              [Date.parse(day(2)), 1],
            ],
          ],
        ] as [string, string[], Stage[], unknown[][]][]) {
          for (const engine of engines) {
            await engine.raw(`DROP TABLE IF EXISTS ${nativeTable(engine, "later")}`, []);
            await engine.create(
              "later",
              kept,
              times.map((at, index) => [
                at === day(1) ? index + 1 : 2_000_000_000,
                1,
                ...types.map(() => at),
              ]),
            );
            for (const source of sources) {
              for (const maxRows of [undefined, 1, 2, 2000]) {
                const label = `${engine.name}, ${form}, over ${source}, ${maxRows ?? "every row"}`;
                const { request, decoding } = askOver(source, "later", steps, { maxRows });
                expect.soft(request.text, label).not.toContain(" AS whole FROM ");
                expect
                  .soft(await run(engine, request, decoding, zones), label)
                  .toEqual(answer.slice(0, maxRows));
              }
            }
          }
        }
      }, 60_000);

      it("takes no part of a group for the whole where rows tie", async () => {
        for (const engine of engines) {
          // Forty times of one key, and one row of each kind that shows blank.
          const tied = nativeTable(engine, "tied");
          await engine.raw(
            `CREATE TABLE ${tied} AS SELECT n AS id, 1 AS k, ${types
              .map(
                ([type]) =>
                  `CAST(CASE n WHEN 7 THEN 'infinity' WHEN 21 THEN '-infinity' WHEN 33 THEN NULL ELSE CAST(TIMESTAMP '2024-01-01' + n * INTERVAL '1 day' AS text) END AS ${type}) AS a_${type}`,
              )
              .join(", ")} FROM generate_series(1, 40) AS n`,
            [],
          );
          for (const later of [{ orderBy: [{ by: col("k"), direction: "asc" }] }, {}] as Stage[]) {
            const sizes = new Set<number>();
            for (let limit = 1; limit <= 39; limit++) {
              const { request, decoding } = askSaved("tied", counted(["k", AT]), later, {
                maxRows: limit,
              });
              const rows = await run(engine, request, decoding, zones);
              expect(rows).toHaveLength(Math.min(limit, 38));
              for (const [, at, size] of rows) if (at === null) sizes.add(Number(size));
            }
            expect([...sizes], engine.name).toEqual([3]);
          }
        }
      });

      it("reads once where an aggregate has a part in the order or in a later group", () => {
        const text = (...steps: Stage[]) => ask("many", steps, { maxRows: 5 }).request.text;
        const many = [{ by: { type: "output" as const, name: "n" }, direction: "desc" as const }];
        for (const steps of [
          [counted([AT], many), { filters: [more(1)] }],
          [counted([AT]), { orderBy: [{ by: col("n"), direction: "desc" }] }],
          [counted([AT]), again("n")],
          [counted([AT]), { aggregations: [n] }],
          [counted(["k"]), { filters: [more(1)] }],
        ] as Stage[][]) {
          expect(text(...steps).match(/\."many" AS t0/g), JSON.stringify(steps)).toHaveLength(1);
          expect(text(...steps)).not.toContain(" AS whole FROM ");
        }
      });

      it("stops reading at its limit, by an index of its keys", async () => {
        for (const engine of engines) {
          // Two rows of each time, and one that shows blank just after the first two groups.
          const edge = nativeTable(engine, "edge");
          await engine.raw(
            `CREATE TABLE ${edge} AS SELECT n AS id, n AS k, ${types
              .map(
                ([type]) =>
                  `CAST(TIMESTAMP '2024-01-01' + n * INTERVAL '1 day' AS ${type}) AS a_${type}`,
              )
              .join(", ")} FROM generate_series(1, 2048) AS n, generate_series(1, 2)`,
            [],
          );
          await engine.raw(
            `INSERT INTO ${edge} VALUES (0, 3, '-infinity', '-infinity', '-infinity')`,
            [],
          );
          await engine.raw(`CREATE INDEX ON ${edge} (k, a_timestamptz)`, []);
          await engine.raw(`ANALYZE ${edge}`, []);
        }
        interface Node {
          "Node Type": string;
          "Relation Name"?: string;
          "Actual Rows": number;
          "Actual Loops": number;
          Plans?: Node[];
        }
        const scans = (node: Node): Node[] => [
          ...(node["Relation Name"] !== undefined && node["Actual Loops"] > 0 ? [node] : []),
          ...(node.Plans ?? []).flatMap(scans),
        ];
        const forms: [string, Stage | Stage[], (typeof sources)[number][], string?][] = [
          ...types.map(([type]): (typeof forms)[number] => [type, by(`a_${type}`), ["a table"]]),
          ["one key", by(AT), ["a saved question", "a question in SQL"]],
          ["a second key", keyed([AT, "k"], undefined), [...sources]],
          ["a third", keyed([AT, "k", "id"], undefined), [...sources]],
          ["the other first", keyed(["k", AT], undefined), [...sources]],
          ["from the last", keyed(["k", AT], [first("k"), first(AT, "desc")]), [...sources]],
          // A blank among the first of two such times: the rows are read again, by their indexes.
          ["a second time", keyed([AT, UNTIL], undefined), ["a table", "a saved question"]],
          ["arithmetic", keyed([AT, "k"], undefined, "ratio"), [...sources]],
          ["then filtered", [counted([AT]), { filters: [more(0)] }], [...sources]],
          [
            "then filtered, a second key",
            [counted(["k", AT]), { filters: [more(0)] }],
            [...sources],
          ],
          ["then grouped again", [counted([AT, "k"]), again(AT)], [...sources]],
          [
            "then filtered, arithmetic",
            [keyed([AT, "k"], undefined, "ratio"), { filters: [call(">", [col("r"), lit(0)])] }],
            [...sources],
          ],
          [
            "then computed with a count",
            [counted([AT]), computed(call("*", [col("n"), lit(2)]))],
            [...sources],
          ],
          ["a blank one past the limit", counted(["k", AT]), [...sources], "edge"],
          [
            "a blank one past the limit, then filtered",
            [counted(["k", AT]), { filters: [more(1)] }],
            [...sources],
            "edge",
          ],
        ];
        for (const engine of engines) {
          for (const [form, stage, over, name = "many"] of forms) {
            for (const source of over) {
              const label = `${engine.name}, ${form}, over ${source}`;
              const { text, params } = askOver(source, name, stage, { maxRows: 2 }).request;
              const [answer] = await engine.raw(`EXPLAIN (ANALYZE, FORMAT JSON) ${text}`, params);
              const plan = answer?.[0];
              const [explained] = (typeof plan === "string" ? JSON.parse(plan) : plan) as [
                { Plan: Node },
              ];
              const read = scans(explained.Plan);
              expect.soft(read.length, label).toBeGreaterThan(0);
              expect
                .soft(
                  read.filter((node) => node["Node Type"] === "Seq Scan"),
                  label,
                )
                .toEqual([]);
              const rows = read.reduce((sum, n) => sum + n["Actual Rows"] * n["Actual Loops"], 0);
              // Rows sorted within a time are taken 32 at a time.
              expect.soft(rows, label).toBeLessThan(100);
            }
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
        // With a limit it is grouped once, as far as its index has to be read. The rows are
        // read again, those of blank times by themselves, only where one was reached too soon.
        const blank = `(t0."created_at" IS NULL OR t0."created_at" = '-infinity' OR t0."created_at" >= (CAST($1 AS timestamp) AT TIME ZONE 'UTC'))`;
        expect(
          statement({ breakouts: [{ name: "at", expr: at }], aggregations: [n], limit: 5 }),
        ).toEqual([
          "SELECT g5.k0 AS c0, g5.k1 AS c1",
          `FROM (WITH g2 AS (SELECT CASE WHEN ${shows("k0")} THEN k0 END AS k0, k1, k0 AS s0`,
          'FROM (SELECT t0."created_at" AS k0, COUNT(*) AS k1',
          from,
          "GROUP BY 1",
          "ORDER BY k0 ASC NULLS LAST",
          "LIMIT 6) AS g1),",
          "g3 AS (SELECT COUNT(s0) = COUNT(k0) OR COUNT(*) < 6 OR COUNT(k0) >= 5 AS whole FROM g2),",
          'g4 AS (SELECT t0."created_at" AS k0, COUNT(*) AS k1',
          from,
          `WHERE NOT ${blank} AND NOT (SELECT whole FROM g3)`,
          "GROUP BY 1",
          "ORDER BY k0 ASC NULLS LAST",
          "LIMIT 5)",
          "SELECT k0, SUM(k1) AS k1 FROM g2 WHERE (SELECT whole FROM g3) GROUP BY k0",
          "UNION ALL",
          "SELECT k0, k1 FROM g4",
          "UNION ALL",
          `(SELECT CASE WHEN ${shows('t0."created_at"')} THEN t0."created_at" END AS k0, COUNT(*) AS k1`,
          from,
          `WHERE (${blank}) AND NOT (SELECT whole FROM g3) AND (SELECT COUNT(*) FROM g4) < 5`,
          "GROUP BY 1)) AS g5",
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

      it("writes a summary a later step limits twice, the second to run only where the first is not told right", () => {
        const at = 't0."created_at"';
        const end = "(CAST($1 AS timestamp) AT TIME ZONE 'UTC')";
        const blank = `(${at} IS NULL OR ${at} = '-infinity' OR ${at} >= ${end})`;
        const { text } = compile(
          resolve(
            tableQuery(
              "postgres",
              "orders",
              {
                breakouts: [{ name: "at", expr: col("created_at") }],
                aggregations: [{ name: "n", expr: call("count", []) }],
              },
              { filters: [call(">", [col("n"), lit(1)])], limit: 5 },
            ),
            metadata,
          ),
          postgres,
          { reportTimeZone: "UTC", weekStart: 1 },
        ).request;
        expect(text.split("\n")).toEqual([
          "SELECT g8.c0 AS c0, g8.c1 AS c1",
          "FROM (WITH g5 AS (SELECT t1.c0 AS c0, t1.c1 AS c1, t1.m0 AS m0, t1.c0 AS o0, t1.c0 AS o1",
          `FROM (SELECT ${at} AS c0, COUNT(*) AS c1, CASE WHEN (${at} IS NOT NULL AND ${blank}) THEN 2 WHEN ${at} IS NULL THEN 1 END AS m0`,
          'FROM "public"."orders" AS t0',
          "GROUP BY 1) AS t1",
          "WHERE ((t1.c1 > CAST($2 AS bigint)) OR t1.m0 = 2)",
          "ORDER BY t1.c0 ASC NULLS LAST, t1.c0 ASC NULLS LAST",
          "LIMIT 6),",
          "g6 AS (SELECT COALESCE(MAX(m0), 0) < 2 OR COUNT(*) - COUNT(m0) >= 5 AS whole FROM g5)",
          "SELECT c0, c1, o0, o1 FROM g5 WHERE (SELECT whole FROM g6) AND COALESCE(m0, 0) < 2",
          "UNION ALL",
          "SELECT c0, c1, o0, o1 FROM (SELECT t4.c0 AS c0, t4.c1 AS c1, t4.c0 AS o0, t4.c0 AS o1",
          `FROM (SELECT CASE WHEN (ISFINITE(g3.k0) AND g3.k0 < ${end}) THEN g3.k0 END AS c0, SUM(g3.k1) AS c1`,
          'FROM (SELECT t2."created_at" AS k0, COUNT(*) AS k1',
          'FROM "public"."orders" AS t2',
          "GROUP BY 1) AS g3",
          "GROUP BY 1) AS t4",
          "WHERE (t4.c1 > CAST($2 AS bigint))",
          "ORDER BY t4.c0 ASC NULLS LAST, t4.c0 ASC NULLS LAST",
          "LIMIT 5) AS g7 WHERE NOT (SELECT whole FROM g6)) AS g8",
          "ORDER BY g8.o0 ASC NULLS LAST, g8.o1 ASC NULLS LAST",
          "LIMIT 5",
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
