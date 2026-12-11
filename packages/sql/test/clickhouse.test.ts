import type { Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { lex, resolve, resolveRelativeTimes } from "@novi/query";
import { describe, expect, it } from "vitest";
import { clickhouse, compile, param, render, sql, tryCompile } from "../src/index.ts";
import { CLICKHOUSE } from "./engines/clickhouse.ts";
import { forEachEngine, run } from "./engines.ts";
import { DATASOURCE, relations, schemaOf, tableQuery } from "./fixtures.ts";
import { expectBinding } from "./harness.ts";
import { expectNested } from "./nested-arrays.ts";
import { relation, settings as stagedSettings } from "./staged.ts";
import { relation as storedRelation, x } from "./stored-doubles.ts";
import { column, NOW, NY, timesQuery } from "./stored-times.ts";
import { compileFor, info, tableQuery as textQuery } from "./text-columns.ts";

/**
 * What must hold in ClickHouse statements themselves: values are typed query
 * parameters, names are quoted as ClickHouse reads them, and the settings
 * the SQL relies on are declared. What the SQL means is held by the suites
 * every engine runs.
 */

const compiled = (filters: Parameters<typeof call>[1]) =>
  compile(
    resolve(
      tableQuery("clickhouse", "orders", { filters, fields: [col("id")] }),
      metadataFrom(relations("clickhouse")),
    ),
    clickhouse,
    { reportTimeZone: "UTC", weekStart: 1 },
  ).request;

describe("ClickHouse statements", () => {
  it("bind every value as a typed query parameter, never as text", () => {
    const request = compiled([
      call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
      call(">", [col("total"), lit(10.5)]),
      call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
      call("in", [col("quantity"), lit(1), lit(2)]),
    ]);
    expect(request.text).not.toContain("DROP TABLE");
    expect(request.text).toContain("{p1:String}");
    expect(request.text).toContain("{p2:Float64}");
    expect(request.text).toContain("{p3:DateTime64(3, 'UTC')}");
    // A list of choices is one array in the column's own type (`Dialect.bindList`).
    expect(request.text).toContain("IN {p4:Array(Int32)}");
    expect(request.params).toEqual([
      "paid'); DROP TABLE orders; --",
      10.5,
      "2026-01-15 10:00:00.000",
      "[1,2]",
    ]);
    expect(request.kinds).toEqual(["text", "number", "instant", "list"]);
  });

  it("give a missing value a type that holds one, and exact numbers their scale", () => {
    const missing = render(sql`${param(null, "date")}`, clickhouse);
    expect(missing.text).toBe("{p1:Nullable(Date32)}");
    expect(missing.params).toEqual([null]);
    const exact = render(sql`${param("9007199254740993.25", "exact")}`, clickhouse);
    expect(exact.text).toBe("{p1:Decimal(38, 2)}");
  });

  it("sum a column of 32 bits in 64, missing for a group of 2^32 rows or more, and a wider one in 128", () => {
    const summed = (column: string) =>
      compile(
        resolve(
          tableQuery("clickhouse", "orders", {
            aggregations: [{ name: "s", expr: call("sum", [col(column)]) }],
          }),
          metadataFrom(relations("clickhouse")),
        ),
        clickhouse,
        { reportTimeZone: "UTC", weekStart: 1 },
      ).request.text;
    // `quantity` is an Int32, `id` an Int32, `total` a Decimal.
    expect(summed("quantity")).toContain(
      "if(count() < 4294967296, sumOrNull(toInt64(t0.`quantity`)), NULL)",
    );
    expect(summed("total")).not.toContain("count()");
  });

  it("quote names as ClickHouse reads them, backslashes included", () => {
    expect(clickhouse.quoteIdentifier("plain")).toBe("`plain`");
    expect(clickhouse.quoteIdentifier("a`b")).toBe("`a\\`b`");
    expect(clickhouse.quoteIdentifier("a\\`; DROP")).toBe("`a\\\\\\`; DROP`");
    expect(() => clickhouse.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("declare the settings their meaning depends on", () => {
    expect(clickhouse.session?.settings).toMatchObject({
      join_use_nulls: 1,
      join_default_strictness: "ALL",
      transform_null_in: 0,
      enable_positional_arguments: 1,
      session_timezone: "UTC",
      limit: 0,
      group_by_overflow_mode: "throw",
    });
  });

  it("find ClickHouse's own placeholders and quoted names in native text", () => {
    const { tokens } = lex(
      "select `a\\`{{x}}`, {y:String} from t where z = {{z}} # {{comment}}",
      clickhouse.syntax,
    );
    expect(tokens.filter((token) => token.kind === "tag")).toEqual([
      expect.objectContaining({ name: "z" }),
    ]);
    expect(tokens.filter((token) => token.kind === "placeholder")).toEqual([
      expect.objectContaining({ text: "{y:String}" }),
    ]);
  });

  it("refuses a list longer than ClickHouse takes in one value, before sending, in the person's words", () => {
    const long = "x".repeat(200);
    const query = tableQuery("clickhouse", "orders", {
      filters: [
        call("in", [
          col("status"),
          ...Array.from({ length: 1000 }, (_, index) => lit(`${long}${index}`)),
        ]),
      ],
      fields: [col("id")],
    });
    const resolved = resolve(query, metadataFrom(relations("clickhouse")));
    const result = tryCompile(resolved, clickhouse, { reportTimeZone: "UTC", weekStart: 1 });
    expect(result.ok ? [] : result.diagnostics.map((d) => d.message)).toEqual([
      "This question compares a value with 1000 choices, more than ClickHouse takes in one list (128 KiB of text). Use fewer choices, or shorter ones.",
    ]);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("ClickHouse's filters on stored times", () => {
      it("read only the parts and granules a filter on a stored time needs", async () => {
        const [clickhouse] = engines;
        if (clickhouse === undefined) return;
        const schema = schemaOf(clickhouse.id) as string;
        // A minute a row from October to February: a partition a month, sorted by time.
        const minutes = 200_000;
        await clickhouse.raw(
          `CREATE TABLE \`${schema}\`.\`times\` (\`id\` UInt64, \`instant\` DateTime('UTC'))
       ENGINE = MergeTree PARTITION BY toYYYYMM(\`instant\`) ORDER BY (\`instant\`, \`id\`)
       SETTINGS index_granularity = 1024`,
          [],
        );
        await clickhouse.raw(
          `INSERT INTO \`${schema}\`.\`times\` SELECT number, toDateTime('2025-10-01 00:00:00', 'UTC') + number * 60 FROM numbers(${minutes})`,
          [],
        );
        const relation: RelationInfo = {
          schema,
          name: "times",
          displayName: "Times",
          columns: [
            column("id", "integer", null, "UInt64"),
            column("instant", "datetime", "instant", "DateTime('UTC')"),
          ],
        };
        const metadata = metadataFrom([relation]);
        const cases: [string, Expr, number, number][] = [
          // Label, filter, the first instant it keeps, and the first it does not (New York's days).
          [
            "previous 7 days",
            call("time-relative", [col("instant")], {
              direction: "last",
              amount: 7,
              unit: "day",
              includeCurrent: false,
            }),
            Date.parse("2026-01-13T05:00:00Z"),
            Date.parse("2026-01-20T05:00:00Z"),
          ],
          [
            "is on a day",
            call("=", [col("instant"), lit("2026-01-15", "date")]),
            Date.parse("2026-01-15T05:00:00Z"),
            Date.parse("2026-01-16T05:00:00Z"),
          ],
          [
            "a clicked month bar",
            call("=", [
              call("time-bucket", [col("instant")], { unit: "month" }),
              lit("2025-12-01T05:00:00Z", "datetime"),
            ]),
            Date.parse("2025-12-01T05:00:00Z"),
            Date.parse("2026-01-01T05:00:00Z"),
          ],
        ];
        for (const [label, filter, from, to] of cases) {
          const query = resolveRelativeTimes(timesQuery(schema, filter), NOW, NY, 1);
          const compiled = compile(resolve(query, metadata), clickhouse.dialect, {
            reportTimeZone: NY,
            sourceTimeZone: NY,
            weekStart: 1,
          });
          const rows = await run(clickhouse, compiled.request, compiled.decoding, {
            reportTimeZone: NY,
            sourceTimeZone: NY,
          });
          const kept = (to - from) / 60_000;
          expect({ label, rows: rows.length }).toEqual({ label, rows: kept });
          const plan = (
            await clickhouse.raw(
              `EXPLAIN indexes = 1 ${compiled.request.text}`,
              compiled.request.params,
            )
          )
            .map((row) => String(row[0]))
            .join("\n");
          // The parts' time ranges and the sort key are both used, on the bare column.
          const keysOf = (index: string) =>
            /Keys:\s*\n\s*(\S+)/.exec(plan.split(new RegExp(`\\n\\s*${index}\\n`))[1] ?? "")?.[1];
          expect({ label, minMax: keysOf("Min-Max"), primary: keysOf("PrimaryKey") }).toEqual({
            label,
            minMax: "instant",
            primary: "instant",
          });
          // What is read in the end: the parts of the months the range touches, and
          // about the granules of 1,024 rows its rows are in, of 196.
          const read = /Parts: (\d+) \| Granules: (\d+)/.exec(plan);
          const months = new Date(to - 1).getUTCMonth() === new Date(from).getUTCMonth() ? 1 : 2;
          expect({ label, parts: Number(read?.[1]) }).toEqual({ label, parts: months });
          const granules = Number(read?.[2]);
          expect({ label, granules }).toEqual({
            label,
            granules: expect.toBeOneOf(
              Array.from({ length: 3 }, (_, extra) => Math.ceil(kept / 1024) + extra),
            ),
          });
        }
      });
    });
  },
  { of: [CLICKHOUSE] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("ClickHouse reads only the granules one value or a list of them needs", () => {
      it("on a sorted IPv4 column", async () => {
        for (const on of engines) {
          const schema = schemaOf(on.id) as string;
          await on.raw(
            `CREATE TABLE \`${schema}\`.\`addresses\` (\`id\` UInt64, \`ip\` IPv4)
         ENGINE = MergeTree ORDER BY (\`ip\`) SETTINGS index_granularity = 1024`,
            [],
          );
          await on.raw(
            `INSERT INTO \`${schema}\`.\`addresses\` SELECT number, toIPv4(167772160 + number) FROM numbers(200000)`,
            [],
          );
          const relation: RelationInfo = {
            schema,
            name: "addresses",
            displayName: "addresses",
            columns: [info("id", "integer", "UInt64"), info("ip", "string", "IPv4")],
          };
          const read = async (filter: ReturnType<typeof call>) => {
            const request = compileFor(
              on.dialect,
              [relation],
              textQuery(schema, "addresses", { filters: [filter], fields: [col("id")] }),
            );
            const rows = await on.raw(request.text, request.params, request.kinds);
            const plan = (await on.raw(`EXPLAIN indexes = 1 ${request.text}`, request.params))
              .map((row) => String(row[0]))
              .join("\n");
            const granules = /Parts: \d+ \| Granules: (\d+)/.exec(plan)?.[1];
            return { rows: rows.map((row) => String(row[0])), granules: Number(granules) };
          };
          // 10.0.0.2 is 167772162: row 2.
          expect(await read(call("=", [col("ip"), lit("10.0.0.2")]))).toEqual({
            rows: ["2"],
            granules: 1,
          });
          expect(
            await read(call("in", [col("ip"), lit("10.0.0.2"), lit("nope"), lit(null)])),
          ).toEqual({
            rows: ["2"],
            granules: 1,
          });
        }
      }, 60_000);
    });
  },
  { of: [CLICKHOUSE] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("ClickHouse's filters moved into the stage before", () => {
      it("read only the granules a bin or a bucket past the first stage needs", async () => {
        for (const clickhouse of engines) {
          const schema = schemaOf(clickhouse.id) as string;
          // 200,000 rows, a tenth and a minute apart: one table sorted by the number, one by the time.
          for (const [table, key] of [
            ["by_x", "x"],
            ["by_at", "at"],
          ]) {
            await clickhouse.raw(
              `CREATE TABLE \`${schema}\`.\`${table}\` (\`id\` Int32, \`x\` Float64, \`at\` DateTime64(3, 'UTC'))
         ENGINE = MergeTree ORDER BY \`${key}\` SETTINGS index_granularity = 1024`,
              [],
            );
            await clickhouse.raw(
              `INSERT INTO \`${schema}\`.\`${table}\` SELECT number, number / 10, toDateTime64('2026-01-01 00:00:00', 3, 'UTC') + number * 60 FROM numbers(200000)`,
              [],
            );
          }
          const metadata = metadataFrom([
            { ...relation(clickhouse.id), name: "by_x" },
            { ...relation(clickhouse.id), name: "by_at" },
          ]);
          const day = Date.parse("2026-01-15T05:00:00Z");
          for (const [label, table, breakout, filter, expected, granules] of [
            [
              "a bin",
              "by_x",
              call("bin", [col("x")], { width: 10 }),
              call("=", [col("b"), lit(500)]),
              [[500, 100]],
              [1, 2],
            ],
            [
              "a day",
              "by_at",
              call("time-bucket", [col("at")], { unit: "day" }),
              call("=", [col("b"), lit(new Date(day).toISOString(), "datetime")]),
              [[day, 1440]],
              [2, 3, 4],
            ],
          ] as const) {
            const query: StructuredQuery = {
              type: "structured",
              version: 1,
              datasourceId: DATASOURCE,
              source: { type: "table", schema, table },
              stages: [
                {
                  breakouts: [{ name: "b", expr: breakout }],
                  aggregations: [{ name: "count", expr: call("count", []) }],
                },
                { filters: [filter] },
              ],
            };
            const statement = compile(resolve(query, metadata), clickhouse.dialect, stagedSettings);
            const rows = await run(
              clickhouse,
              statement.request,
              statement.decoding,
              stagedSettings,
            );
            expect({ label, rows }).toEqual({ label, rows: expected });
            const plan = (
              await clickhouse.raw(
                `EXPLAIN indexes = 1 ${statement.request.text}`,
                statement.request.params,
              )
            )
              .map((row) => String(row[0]))
              .join("\n");
            const read = /Parts: \d+ \| Granules: (\d+)/.exec(plan);
            // Of 196 granules of 1,024 rows: about the ones the bin's or day's rows are in.
            expect({ label, granules: Number(read?.[1]) }).toEqual({
              label,
              granules: expect.toBeOneOf([...granules]),
            });
          }
        }
      });
    });
  },
  { of: [CLICKHOUSE] },
);

forEachEngine(
  ({ engines, it }) => {
    describe("ClickHouse's doubles stored infinite or not a number", () => {
      it("leave doubles that are not finite out by a filter answered from the sort key's granules", async () => {
        for (const clickhouse of engines) {
          const schema = schemaOf(clickhouse.id) as string;
          // 200,000 doubles in order, with infinities and not-a-number among them.
          await clickhouse.raw(
            `CREATE TABLE \`${schema}\`.\`sorted\` (\`id\` UInt64, \`x\` Float64)
       ENGINE = MergeTree ORDER BY \`x\` SETTINGS index_granularity = 1024`,
            [],
          );
          await clickhouse.raw(
            `INSERT INTO \`${schema}\`.\`sorted\` SELECT number, multiIf(number % 1000 = 1, inf, number % 1000 = 2, -inf, number % 1000 = 3, nan, toFloat64(number)) FROM numbers(200000)`,
            [],
          );
          const sorted: RelationInfo = { ...storedRelation(clickhouse), name: "sorted" };
          const metadata = metadataFrom([sorted]);
          for (const [label, filter, kept] of [
            ["at least 190,000", call(">=", [x, lit(190_000)]), 10_000 - 30],
            ["below 5,000", call("<", [x, lit(5_000)]), 5_000 - 15],
          ] as const) {
            const query: StructuredQuery = {
              type: "structured",
              version: 1,
              datasourceId: DATASOURCE,
              source: { type: "table", schema, table: "sorted" },
              stages: [{ filters: [filter], fields: [col("id")] }],
            };
            const compiled = compile(resolve(query, metadata), clickhouse.dialect, {
              reportTimeZone: "UTC",
              weekStart: 1,
            });
            const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
            const rows = await run(clickhouse, compiled.request, compiled.decoding, zones);
            expect({ label, rows: rows.length }).toEqual({ label, rows: kept });
            const plan = (
              await clickhouse.raw(
                `EXPLAIN indexes = 1 ${compiled.request.text}`,
                compiled.request.params,
              )
            )
              .map((row) => String(row[0]))
              .join("\n");
            // The sort key is used, and about the granules of 1,024 rows the range is in, of 195.
            const read = /PrimaryKey[\s\S]*?Granules: (\d+)\/(\d+)/.exec(plan);
            const granules = Number(read?.[1]);
            expect({ label, granules, of: Number(read?.[2]) }).toEqual({
              label,
              granules: expect.toBeOneOf(
                Array.from({ length: 4 }, (_, extra) => Math.ceil(kept / 1024) + extra),
              ),
              of: 195,
            });
          }
        }
      });
    });
  },
  { of: [CLICKHOUSE] },
);

describe("ClickHouse's exact numbers", () => {
  it("are bound as written", () => {
    expectBinding(clickhouse, [["99999999999999999999999999999999999999", "bound"]]);
  });
});

forEachEngine(
  ({ engines, it }) => {
    describe("nested arrays", () => {
      it("answer as the engine answers the text as written, never read as an optional clause", async () => {
        for (const engine of engines)
          await expectNested(engine, ["literal", "brackets", "index", "one"]);
      });
    });
  },
  { of: [CLICKHOUSE] },
);
