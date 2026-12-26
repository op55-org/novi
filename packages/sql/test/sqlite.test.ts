import { call, col, custom, lit, metadataFrom, type Stage } from "@novi/core";
import { lex, resolve } from "@novi/query";
import { beforeAll, describe, expect, it as plainIt } from "vitest";
import { compile, sqlite, tryCompile } from "../src/index.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { forEachDialect, forEachEngine } from "./engines.ts";
import { DATASOURCE, nativeTable, relations, tableQuery } from "./fixtures.ts";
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
          await createJoined(engine);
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
