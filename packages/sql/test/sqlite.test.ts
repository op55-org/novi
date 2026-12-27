import { DatabaseSync } from "node:sqlite";
import {
  type BaseType,
  type ColumnInfo,
  call,
  col,
  custom,
  lit,
  metadataFrom,
  type Stage,
} from "@novi/core";
import { lex, resolve } from "@novi/query";
import { beforeAll, describe, expect, it as plainIt } from "vitest";
import { compile, render, sqlite, tryCompile } from "../src/index.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { forEachDialect, forEachEngine } from "./engines.ts";
import { DATASOURCE, describedColumn, nativeTable, relations, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { createJoined, joinedRelations, joinQuery } from "./stored-doubles.ts";
import { summary, WRITTEN } from "./written-sql.ts";

/**
 * What only SQLite is held to: what its dialect keeps as text, and how its
 * planner reads what the compiler writes. What its SQL means is held by
 * the suites every engine runs.
 */

describe("SQLite's stored times", () => {
  plainIt(
    "keep instants and readings as text, which may not sort as their times do: filters convert them",
    () => {
      expect(sqlite.time.ordered.has("instant")).toBe(false);
      expect(sqlite.time.ordered.has("local")).toBe(false);
    },
  );
});

plainIt("binds a `:name` wherever it stands, and reads no path into a value", () => {
  const { named, paths } = sqlite.syntax.placeholders;
  expect(named).toContain(":");
  expect(paths).toBeUndefined();
  for (const value of ["(x)", "'x'", '"x"', "[x]", "`x`"]) {
    const { tokens } = lex(`SELECT ${value}:name`, sqlite.syntax);
    expect(tokens.map(({ kind }) => kind)).toEqual(["text", "placeholder"]);
  }
});

forEachEngine(
  ({ engines, it }) => {
    describe("a join on two stored doubles", () => {
      beforeAll(async () => {
        for (const engine of engines) {
          await createJoined(engine, { keys: 20, rows: 100 });
          await engine.raw(`CREATE INDEX dim_x ON ${nativeTable(engine, "dim")} (x)`, []);
          await engine.raw(`CREATE INDEX facts_x ON ${nativeTable(engine, "facts")} (x)`, []);
        }
      });

      it("reads one side through the other's index, by equality", async () => {
        for (const engine of engines) {
          const { text, params } = compile(
            resolve(joinQuery(engine), metadataFrom(joinedRelations(engine)), {
              keyTypes: engine.dialect.keyTypes,
            }),
            engine.dialect,
            { reportTimeZone: "UTC", weekStart: 1 },
          ).request;
          const plan = (await engine.raw(`EXPLAIN QUERY PLAN ${text}`, params))
            .map((row) => String(row[3]))
            .join("\n");
          expect(plan).toMatch(/SEARCH t\d USING (COVERING )?INDEX \w+ \(x=\?\)/);
        }
      });
    });
  },
  { of: [SQLITE] },
);

plainIt("finds a fraction kept in a column declared INTEGER by the time it is shown as", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE counts (id INTEGER PRIMARY KEY, at INTEGER);
    CREATE INDEX by_at ON counts (at);
    INSERT INTO counts VALUES (1, 0), (2, 0.0005), (3, 0.001), (4, -0.0005)`);
  const relation = {
    schema: null,
    name: "counts",
    displayName: "Counts",
    columns: [
      describedColumn("id", "integer", "INTEGER"),
      describedColumn("at", "integer", "INTEGER", "epoch-seconds"),
    ],
  };
  const shown = lit("1970-01-01T00:00:00.000Z", "datetime");
  for (const [operator, ids] of [
    ["=", [1, 2]],
    ["in", [1, 2]],
    ["!=", [3, 4]],
    ["<=", [1, 2, 4]],
    [">", [3]],
  ] as const) {
    const query = tableQuery(sqlite.id, "counts", {
      filters: [call(operator, [col("at"), shown])],
      fields: [col("id")],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
    const { text, params } = compile(resolve(query, metadataFrom([relation])), sqlite, {
      reportTimeZone: "UTC",
      weekStart: 1,
    }).request;
    const rows = db.prepare(text).all(...(params as never[]));
    expect(
      rows.map((row) => Object.values(row)[0]),
      operator,
    ).toEqual(ids);
    if (operator !== "=") continue;
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${text}`).all(...(params as never[]));
    expect(plan.map((row) => row.detail).join()).toMatch(/by_at \(at>\? AND at<\?\)/);
  }
  db.close();
});

/** The kinds SQLite tells of a table's columns from its first `rows` rows. */
const readKinds = (
  db: DatabaseSync,
  name: string,
  columns: string[],
  { rows = 10_000, kind = "table", sortKey = [] as string[], key = [] as string[] } = {},
) => {
  const all = db.prepare(`SELECT name FROM pragma_table_xinfo('${name}')`).all();
  const table = {
    ...{ schema: null, name, kind, sortKey },
    columns: all.map((row) => ({
      name: String(row.name),
      primaryKey: key.includes(String(row.name)),
    })),
  };
  const statement = sqlite.readKinds?.(table, columns, rows);
  if (!statement) throw Error("SQLite reads kinds");
  const { text, params } = render(statement, sqlite);
  expect(params).toEqual([]);
  return Object.values(db.prepare(text).get() ?? {});
};

describe("what SQLite's columns hold", () => {
  plainIt("is told by every value, a text by the whole of it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE things (words STRING, "a ""price""" EURO, raw UUID, both UUID, none STRING,
        blank STRING, late STRING, zero STRING);
      INSERT INTO things VALUES ('Lamp', 1.5, x'01', x'01', NULL, '', NULL, NULL),
        (7, '', NULL, 7, NULL, '   ', printf('%104s', 'Lamp'), char(0) || 'Lamp')`);
    const columns = ["words", 'a "price"', "raw", "both", "none", "blank", "late", "zero"];
    expect(readKinds(db, "things", columns)).toEqual([
      "text",
      "number",
      "binary",
      "number",
      null,
      null,
      "text",
      "text",
    ]);
    db.exec("DELETE FROM things");
    expect(readKinds(db, "things", ["words"])).toEqual([null]);
  });

  plainIt("is told by the same first rows whatever indexes there are", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE things (name STRING); INSERT INTO things VALUES (1), (2), ('x');
      CREATE TABLE kept (id STRING, name STRING, PRIMARY KEY (id)) WITHOUT ROWID;
      INSERT INTO kept VALUES (1, 1), (2, 2), (3, 'x');
      CREATE VIEW both AS SELECT name FROM things WHERE name < 2 UNION ALL SELECT 'x'`);
    const kinds = () => [
      ...[2, 3].map((rows) => readKinds(db, "things", ["name"], { rows })[0]),
      ...[2, 3].map((rows) => readKinds(db, "kept", ["name"], { rows, sortKey: ["id"] })[0]),
    ];
    expect(kinds()).toEqual(["number", "text", "number", "text"]);
    db.exec("CREATE INDEX t ON things (name DESC); CREATE INDEX k ON kept (name DESC); ANALYZE");
    expect(kinds()).toEqual(["number", "text", "number", "text"]);
    // A view is told by what it shows, every part of it.
    expect(readKinds(db, "both", ["name"], { kind: "view" })).toEqual(["text"]);
  });
});

describe("what a table's first rows are", () => {
  // Every row holds the same under these names, so an order by them is the index's.
  plainIt.each([
    ["one name of its rows' identifier", "ROWID INTEGER", "ROWID", []],
    ["two of them", "rowid INTEGER, _RowId_ INTEGER", "rowid, _rowid_", []],
    ["all, with a key", "id TEXT PRIMARY KEY NOT NULL, rowid, _rowid_, oid", "rowid", ["id"]],
    ["all, and has no key", "rowid INTEGER, _rowid_ INTEGER, oid INTEGER", "rowid", []],
  ])("no index changes, where its columns take %s", (_, declared, indexed, key) => {
    const db = new DatabaseSync(":memory:");
    const names = declared.split(", ").map((column) => column.split(" ")[0]);
    const values = (row: number) => names.map((name) => (name === "id" ? `'${row}'` : "0"));
    db.exec(`CREATE TABLE things (${declared}, v STRING);
      INSERT INTO things VALUES (${values(1)}, 1), (${values(2)}, 2), (${values(3)}, 'Lamp')`);
    const kinds = () => [2, 3].map((rows) => readKinds(db, "things", ["v"], { rows, key })[0]);
    expect(kinds()).toEqual(["number", "text"]);
    db.exec(`CREATE INDEX covering ON things (${indexed}, v DESC); CREATE INDEX v ON things (v DESC);
      ANALYZE`);
    expect(kinds()).toEqual(["number", "text"]);
  });
});

describe.each<[string, BaseType]>([
  ["INTEGER", "integer"],
  ["DECIMAL(8,2)", "decimal"],
  ["REAL", "float"],
  // A name SQLite does not know: the column is one of numbers by what it holds.
  ["EURO", "decimal"],
])("a blank in a column of numbers declared %s", (declared, baseType) => {
  forEachEngine(
    ({ engines, it }) => {
      const info = (name: string, as: BaseType, type: string, primaryKey = false): ColumnInfo => ({
        name,
        displayName: name,
        baseType: as,
        databaseType: type,
        semanticType: null,
        temporalStorage: null,
        primaryKey,
        foreignKey: null,
        visibility: "visible",
        display: null,
        fingerprint: null,
      });
      const metadata = {
        ...metadataFrom([
          {
            schema: null,
            name: "sales",
            displayName: "Sales",
            columns: [info("id", "integer", "INTEGER", true), info("price", baseType, declared)],
          },
          {
            schema: null,
            name: "prices",
            displayName: "Prices",
            columns: [info("price", baseType, declared), info("label", "string", "TEXT")],
          },
        ]),
        keyTypes: sqlite.keyTypes,
      };
      const price = col("price");
      const compiled = (...stages: Stage[]) =>
        compile(resolve(tableQuery("sqlite", "sales", ...stages), metadata), sqlite, {
          reportTimeZone: "UTC",
          weekStart: 1,
        }).request;
      const rows = async (...stages: Stage[]) => {
        const { text, params, kinds } = compiled(...stages);
        const [found] = await Promise.all(engines.map((engine) => engine.raw(text, params, kinds)));
        return found?.map((row) =>
          row.map((value) => (typeof value === "bigint" ? Number(value) : value)),
        );
      };
      const summary = (fn: string) =>
        rows({ aggregations: [{ name: "value", expr: call(fn, [price]) }] });

      beforeAll(async () => {
        for (const engine of engines) {
          await engine.raw(`CREATE TABLE sales (id INTEGER PRIMARY KEY, price ${declared})`, []);
          await engine.raw("CREATE INDEX by_price ON sales (price)", []);
          await engine.raw(
            "INSERT INTO sales VALUES (1, 3.5), (2, ''), (3, '  '), (4, NULL), (5, 4), (6, -1.5)",
            [],
          );
          await engine.raw(`CREATE TABLE prices (price ${declared}, label TEXT)`, []);
          await engine.raw("INSERT INTO prices VALUES (4, 'four'), ('', 'none')", []);
        }
      });

      it("is not averaged as a zero", async () => expect(await summary("avg")).toEqual([[2]]));
      it("is not counted", async () => expect(await summary("count")).toEqual([[3]]));
      it("is not the largest", async () => expect(await summary("max")).toEqual([[4]]));
      it("adds nothing", async () => expect(await summary("sum")).toEqual([[6]]));
      it("is not greater than a number", async () => {
        const by = [{ by: col("id"), direction: "asc" as const }];
        const where = (fn: string, ...values: number[]) =>
          rows({
            fields: [col("id")],
            filters: [call(fn, [price, ...values.map((value) => lit(value))])],
            orderBy: by,
          });
        expect(await where(">", 0)).toEqual([[1], [5]]);
        expect(await where(">=", 3.5)).toEqual([[1], [5]]);
        expect(await where("<", 4)).toEqual([[1], [6]]);
        expect(await where("in", 4, -1.5)).toEqual([[5], [6]]);
        expect(await where("is-null")).toEqual([[2], [3], [4]]);
        expect(await where("not-null")).toEqual([[1], [5], [6]]);
      });

      it("is missing where it is shown, sorted, grouped and computed with", async () => {
        const sorted = (direction: "asc" | "desc") =>
          rows({ fields: [price], orderBy: [{ by: price, direction }] });
        expect(await sorted("asc")).toEqual([[-1.5], [3.5], [4], [null], [null], [null]]);
        expect(await sorted("desc")).toEqual([[4], [3.5], [-1.5], [null], [null], [null]]);
        const counted = {
          aggregations: [{ name: "n", expr: call("count", []) }],
        };
        const more = { name: "more", expr: call("+", [price, lit(1)]) };
        const cases: [added: number, stages: Stage[]][] = [
          [0, [{ breakouts: [{ name: "v", expr: price }], ...counted }]],
          [1, [{ custom: [more], breakouts: [{ name: "v", expr: custom("more") }], ...counted }]],
          [0, [{ fields: [price] }, { breakouts: [{ name: "v", expr: price }], ...counted }]],
        ];
        for (const [added, stages] of cases) {
          const groups = (await rows(...stages)) ?? [];
          expect(new Map(groups.map(([value, count]) => [value, count]))).toEqual(
            new Map<unknown, unknown>([
              [-1.5 + added, 1],
              [3.5 + added, 1],
              [4 + added, 1],
              [null, 3],
            ]),
          );
        }
      });

      it("is one group with the missing ones where a later step joins by it", async () => {
        const n = [{ name: "n", expr: call("count", []) }];
        const passed: Stage = { fields: [price] };
        const grouped: Stage = { breakouts: [{ name: "price", expr: price }], aggregations: n };
        const renamed: Stage = {
          custom: [{ name: "same", expr: price }],
          breakouts: [{ name: "price", expr: custom("same") }],
          aggregations: n,
        };
        const joined: Stage = {
          joins: [
            {
              source: { type: "table", schema: null, table: "prices" },
              alias: "p",
              strategy: "left",
              on: call("=", [price, col("price", { join: "p" })]),
            },
          ],
          fields: [price, col("n"), col("label", { join: "p" })],
        };
        for (const stages of [
          [grouped, joined],
          [passed, grouped, joined],
          [passed, renamed, joined],
          [passed, { ...grouped, limit: 9 }, joined],
        ]) {
          const [refused] = resolve(tableQuery("sqlite", "sales", ...stages), metadata).diagnostics;
          // A decimal is no key SQLite matches exactly.
          if (baseType === "decimal") {
            expect(refused?.message).toMatch(/cannot be matched exactly/);
            continue;
          }
          const found = (await rows(...stages)) ?? [];
          expect(new Set(found)).toEqual(
            new Set([
              [-1.5, 1, null],
              [3.5, 1, null],
              [4, 1, "four"],
              [null, 3, null],
            ]),
          );
          expect(found).toHaveLength(4);
        }
      });

      it("leaves a comparison with a constant to the column's index", async () => {
        for (const engine of engines) {
          for (const [fn, value] of [
            ["=", 4],
            ["<", 4],
            [">=", 3.5],
          ] as const) {
            const { text, params } = compiled({
              fields: [price],
              filters: [call(fn, [price, lit(value)])],
            });
            const plan = await engine.raw(`EXPLAIN QUERY PLAN ${text}`, params);
            expect(plan.map((row) => row[3]).join("\n"), fn).toMatch(
              /SEARCH t0 USING COVERING INDEX by_price \(price/,
            );
          }
        }
      });

      it("leaves a key as it is, read in its own order", async () => {
        const { text, params } = compiled({
          fields: [col("id")],
          orderBy: [{ by: col("id"), direction: "desc" }],
          limit: 2,
        });
        for (const engine of engines) {
          const plan = await engine.raw(`EXPLAIN QUERY PLAN ${text}`, params);
          expect(plan.map((row) => row[3])).toEqual(["SCAN t0"]);
        }
      });
    },
    { of: [SQLITE] },
  );
});

describe("SQLite's exact numbers", () => {
  plainIt("are bound as written, or refused naming the limit", () => {
    expectBinding(sqlite, [
      ["9223372036854775807", "bound"],
      ["-9223372036854775808", "bound"],
      // A double exactly, so it is bound as one.
      ["9223372036854775808", "bound"],
      ["9223372036854775809", "whole numbers from"],
      ["99999999999999999999999999999999999999", "whole numbers from"],
      ["0.1", "bound"],
      ["2.50", "bound"],
      ["0.12345678901234567891", "significant digits"],
    ]);
  });

  plainIt("are refused with a diagnostic, not an error, when compiling", () => {
    const resolved = resolve(
      tableQuery("sqlite", "orders", {
        filters: [call("=", [col("id"), lit("9223372036854775809", "number")])],
        fields: [col("id")],
      }),
      metadataFrom(relations("sqlite")),
    );
    const result = tryCompile(resolved, sqlite, { reportTimeZone: "UTC", weekStart: 1 });
    expect(result).toEqual({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "invalid-literal" })],
    });
  });
});

forEachDialect(
  () => {
    describe("SQLite's SQL, as text", () => {
      plainIt("writes a month in the report's zone by its own function", () => {
        const text = compile(
          resolve(summary("sqlite", null), metadataFrom(relations("sqlite"))),
          sqlite,
          WRITTEN,
        ).request.text;
        expect(text).toContain(
          "NOVI_TO_ZONE(CAST(ROUND(UNIXEPOCH(t0.\"created_at\", 'subsec') * 1000) AS INTEGER), ?1)",
        );
        expect(text).toContain("LIMIT 10");
      });

      plainIt("maps its errors to Novi's codes", () => {
        expect(sqlite.mapError({ errcode: 9 }).code).toBe("query-cancelled");
        expect(sqlite.mapError({ errcode: 14 }).code).toBe("datasource-unavailable");
      });
    });
  },
  { of: [SQLITE] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("an output whose values are of no one kind", () => {
      const compiled = (stages: Stage[], transferred?: true) =>
        compile(
          resolve(
            {
              type: "structured",
              version: 1,
              datasourceId: DATASOURCE,
              source: { type: "question", questionId: "sales" },
              stages,
            },
            metadataFrom([], {
              sales: {
                name: "Sales",
                columns: [
                  {
                    name: "amount",
                    displayName: "amount",
                    reportedName: "amount",
                    baseType: "unknown",
                    kind: "raw",
                    role: "dimension",
                  },
                  {
                    name: "day",
                    displayName: "day",
                    reportedName: "day",
                    baseType: "date",
                    databaseType: "DATE",
                    kind: "raw",
                    role: "dimension",
                  },
                ],
              },
            }),
          ),
          sqlite,
          {
            reportTimeZone: "UTC",
            weekStart: 1,
            ...(transferred ? { transferred } : {}),
            questions: {
              sales: {
                type: "native",
                query: {
                  version: 1,
                  type: "native",
                  language: "sql",
                  datasourceId: DATASOURCE,
                  text: "SELECT 1 AS amount, '2024-01-05' AS day UNION ALL SELECT '0008', 'soon' UNION ALL SELECT NULL, NULL",
                  tags: [],
                },
                values: {},
              },
            },
          },
        ).request;
      const amount = col("amount");
      const run = (stages: Stage[], transferred?: true) => {
        const { text, params, kinds } = compiled(stages, transferred);
        return Promise.all(engines.map((engine) => engine.raw(text, params, kinds)));
      };

      it("passes from step to step, and is grouped, sorted, and counted, as it is", async () => {
        const plain = compiled([{ fields: [amount] }, { fields: [amount] }]);
        expect(plain.text).not.toContain("novi_checked");
        for (const [stages, expected] of [
          [[{ fields: [amount] }], [[1n], ["0008"], [null]]],
          [
            [{ fields: [amount] }, { fields: [amount] }],
            [[1n], ["0008"], [null]],
          ],
          [[{ breakouts: [{ name: "amount", expr: amount }] }], [[1n], ["0008"], [null]]],
          [
            [{ fields: [amount], orderBy: [{ by: amount, direction: "asc" }] }],
            [[1n], ["0008"], [null]],
          ],
          [[{ aggregations: [{ name: "n", expr: call("count", [amount]) }] }], [[2n]]],
          [[{ fields: [amount], filters: [call("not-null", [amount])] }], [[1n], ["0008"]]],
        ] as [Stage[], unknown[][]][]) {
          for (const rows of await run(stages)) {
            expect(new Set(rows.map(([value]) => value))).toEqual(
              new Set(expected.map(([value]) => value)),
            );
            expect(rows).toHaveLength(expected.length);
          }
        }
      });

      it("is passed on as it is beside a day that reads as blank, which is taken as missing", async () => {
        const day = col("day");
        const both = [
          { name: "amount", expr: amount },
          { name: "day", expr: day },
        ];
        const counted = [
          { name: "amounts", expr: call("count", [amount]) },
          { name: "days", expr: call("count", [day]) },
          { name: "different", expr: call("count-distinct", [day]) },
        ];
        const own = custom("own");
        for (const [stages, expected] of [
          [
            [{ breakouts: both, aggregations: [{ name: "n", expr: call("count", []) }] }],
            [
              [1n, "day", 1n],
              ["0008", null, 1n],
              [null, null, 1n],
            ],
          ],
          [
            [
              {
                breakouts: [{ name: "day", expr: day }],
                aggregations: [{ name: "n", expr: call("count", [amount]) }],
              },
            ],
            [
              ["day", 1n],
              [null, 1n],
            ],
          ],
          [[{ aggregations: counted }], [[2n, 1n, 1n]]],
          [[{ fields: [amount, day] }, { aggregations: counted }], [[2n, 1n, 1n]]],
          [
            [
              {
                custom: [{ name: "own", expr: day }],
                aggregations: [{ name: "n", expr: call("count", [own]) }],
              },
            ],
            [[1n]],
          ],
          [[{ fields: [amount], filters: [call("is-null", [day])] }], [["0008"], [null]]],
        ] as [Stage[], unknown[][]][]) {
          for (const rows of await run(stages)) {
            // A day is read as the engine keeps it, so any that is there is said to be one.
            const place = stages[0]?.breakouts?.findIndex(({ name }) => name === "day") ?? -1;
            const said = rows.map((row) =>
              row.map((value, i) => (i === place && value !== null ? "day" : value)),
            );
            expect(new Set(said)).toEqual(new Set(expected));
            expect(said).toHaveLength(expected.length);
          }
        }
        // What refuses the one refuses it beside the other, and the day alone is of one kind.
        const byDay = { breakouts: [{ name: "day", expr: day }] };
        for (const stages of [
          [{ ...byDay, aggregations: [{ name: "total", expr: call("sum", [amount]) }] }],
          [{ ...byDay, aggregations: [{ name: "n", expr: call("count-distinct", [amount]) }] }],
        ] as Stage[][])
          await expect(run(stages)).rejects.toMatchObject({ nativeSource: 0, nativeColumn: 0 });
        await expect(run([{ breakouts: both }], true)).rejects.toMatchObject({ nativeColumn: 0 });
        for (const rows of await run([byDay], true)) expect(rows).toHaveLength(2);
      });

      it("is refused by whatever computes from it, in its own step or a later one", async () => {
        const total = { aggregations: [{ name: "total", expr: call("sum", [amount]) }] };
        for (const stages of [
          [total],
          [{ fields: [amount] }, total],
          [{ aggregations: [{ name: "most", expr: call("max", [amount]) }] }],
          [{ fields: [amount], filters: [call(">", [amount, lit(5)])] }],
          [{ custom: [{ name: "twice", expr: call("*", [amount, lit(2)]) }] }],
          [
            {
              custom: [{ name: "same", expr: amount }],
              aggregations: [{ name: "total", expr: call("sum", [custom("same")]) }],
            },
          ],
        ] as Stage[][]) {
          await expect(run(stages)).rejects.toMatchObject({ nativeSource: 0, nativeColumn: 0 });
        }
        // Loaded for another engine to combine, it would have to be of one kind.
        await expect(run([{ fields: [amount] }], true)).rejects.toMatchObject({ nativeColumn: 0 });
      });
    });
  },
  { of: [SQLITE] },
);
