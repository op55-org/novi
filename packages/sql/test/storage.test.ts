import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TemporalStorage } from "@novi/core";
import { call, col, lit, metadataFrom, parseIsoText } from "@novi/core";
import { resolve, resolveRelativeTimes } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compile, type Dialect } from "../src/index.ts";
import { DIALECTS, dialect as dialectById } from "./dialects.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { DATASOURCE, INTEGER, SCHEMAS, TEXT } from "./fixtures.ts";

/**
 * Filters on stored times stay ranges of the stored column, so an engine can
 * skip data with an index, a partition, or a zone map; and ISO text is read
 * value by value (R1), each value the instant it names.
 */

const NY = "America/New_York";
const NOW = Date.parse("2026-01-20T15:00:00Z");

/** Every way of storing a time, one column each. */
const STORAGES: { name: string; storage: TemporalStorage; type: ColumnInfo["baseType"] }[] = [
  { name: "instant", storage: "instant", type: "datetime" },
  { name: "local", storage: "local", type: "datetime" },
  { name: "day", storage: "date", type: "date" },
  { name: "seconds", storage: "epoch-seconds", type: "datetime" },
  { name: "millis", storage: "epoch-ms", type: "datetime" },
  { name: "text", storage: "iso-text", type: "datetime" },
];

const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  storage: TemporalStorage | null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType: null,
  semanticType: null,
  temporalStorage: storage,
  primaryKey: false,
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

const timesRelation = (schema: string | null): RelationInfo => ({
  schema,
  name: "times",
  displayName: "Times",
  columns: [
    column("id", "integer", null),
    ...STORAGES.map((spec) => column(spec.name, spec.type, spec.storage)),
  ],
});

const timesQuery = (schema: string | null, filter: Expr): StructuredQuery => ({
  type: "structured",
  version: 1,
  datasourceId: DATASOURCE,
  source: { type: "table", schema, table: "times" },
  stages: [{ filters: [filter], fields: [col("id")] }],
});

/**
 * The filters of the invariant, on a column: constants of every kind, a
 * range, a day (R4), a relative period, a bucket compared with a constant
 * (R3, the drill from a bar), and `time-range`. All in January, far from
 * any clock change.
 */
const filters = (name: string): [string, Expr][] => {
  const at = col(name);
  const instant = (text: string) => lit(text, "datetime");
  const month = call("time-bucket", [at], { unit: "month" });
  return [
    [">= instant", call(">=", [at, instant("2026-01-10T12:00:00Z")])],
    ["< instant", call("<", [at, instant("2026-01-10T12:00:00Z")])],
    ["= instant", call("=", [at, instant("2026-01-10T12:00:00Z")])],
    [
      "between",
      call("between", [at, instant("2026-01-05T00:00:00Z"), instant("2026-01-09T00:00:00Z")]),
    ],
    ["is on a day", call("=", [at, lit("2026-01-15", "date")])],
    ["after a day", call(">", [at, lit("2026-01-15", "date")])],
    [
      "previous 7 days",
      call("time-relative", [at], {
        direction: "last",
        amount: 7,
        unit: "day",
        includeCurrent: false,
      }),
    ],
    ["bucket = constant", call("=", [month, instant("2026-01-01T05:00:00Z")])],
    ["bucket < constant", call("<", [month, instant("2026-01-01T05:00:00Z")])],
    ["time-range", call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")])],
  ];
};

const literally = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The WHERE clause of a compiled filter on `times`. */
function whereOf(dialect: Dialect, name: string, filter: Expr): string {
  const schema = dialect.id === "sqlite" ? null : "shop";
  const metadata = metadataFrom([timesRelation(schema)]);
  const query = resolveRelativeTimes(timesQuery(schema, filter), NOW, NY, 1);
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  const text = compile(resolved, dialect, {
    reportTimeZone: NY,
    sourceTimeZone: NY,
    weekStart: 1,
  }).request.text;
  const where = text.split("\n").find((line) => line.startsWith("WHERE "));
  expect({ name, where }).not.toEqual({ name, where: undefined });
  return where ?? "";
}

describe("filters on stored times", () => {
  for (const dialect of DIALECTS) {
    for (const spec of STORAGES) {
      const covered = dialect.time.ordered.has(spec.storage);
      if (!covered) continue;
      it(`stay ranges of the stored column: ${dialect.id}, ${spec.storage}`, () => {
        const stored = `t0.${dialect.quoteIdentifier(spec.name)}`;
        // The column, bare, on the left of a comparison (constants are bound values).
        const bare = new RegExp(`\\(${literally(stored)} (<|<=|=|>=|>) `, "g");
        for (const [label, filter] of filters(spec.name)) {
          const where = whereOf(dialect, label, filter);
          const uses = where.split(stored).length - 1;
          const ranges = where.match(bare) ?? [];
          expect({ label, uses, ranges: ranges.length, where }).toEqual({
            label,
            uses,
            ranges: uses,
            where,
          });
          // A comparison no row can meet ("= 07:00" on a column of days) reads nothing.
          if (where !== "WHERE (1 = 0)") expect(uses).toBeGreaterThan(0);
        }
      });
    }
  }

  it("keep a coarse range on a local column beside the exact condition near a clock change", () => {
    for (const dialect of DIALECTS) {
      if (!dialect.time.ordered.has("local")) continue;
      const stored = `t0.${dialect.quoteIdentifier("local")}`;
      // 06:30 UTC on 1 November is 01:30 EST, a reading New York's clock shows twice.
      const where = whereOf(
        dialect,
        "near",
        call(">=", [col("local"), lit("2026-11-01T06:30:00Z", "datetime")]),
      );
      expect({ dialect: dialect.id, where }).toEqual({
        dialect: dialect.id,
        where: expect.stringMatching(new RegExp(`\\(${literally(stored)} >= `)),
      });
    }
  });

  it("are converted where the stored text may not sort as its time does", () => {
    // ISO text everywhere, and SQLite's text instants and readings: R1 first.
    for (const dialect of DIALECTS) {
      for (const spec of STORAGES) {
        if (dialect.time.ordered.has(spec.storage)) continue;
        const where = whereOf(dialect, spec.storage, filters(spec.name)[0]?.[1] as Expr);
        expect(where).toContain(dialect.quoteIdentifier(spec.name));
      }
    }
    expect(dialectById("sqlite").time.ordered.has("instant")).toBe(false);
    for (const id of ["postgres", "duckdb", "mysql"]) {
      expect(dialectById(id).time.ordered.has("iso-text")).toBe(false);
    }
  });
});

describe("on the engines", () => {
  let engines: Engine[] = [];
  beforeAll(async () => {
    engines = await openEngines();
  });
  afterAll(async () => {
    for (const engine of engines) await engine.close();
  });

  it("DuckDB pushes a range on a stored column into the scan", async () => {
    const duckdb = engines.find((engine) => engine.id === "duckdb") as Engine;
    await duckdb.raw(
      `CREATE TABLE main.times AS SELECT range AS id,
         TIMESTAMPTZ '2026-01-01 00:00:00+00' + to_minutes(range) AS "instant",
         TIMESTAMP '2026-01-01 00:00:00' + to_minutes(range) AS "local",
         CAST(TIMESTAMP '2026-01-01' + to_minutes(range) AS DATE) AS "day",
         1767225600 + range * 60 AS "seconds",
         (1767225600 + range * 60) * 1000 AS "millis",
         CAST(TIMESTAMPTZ '2026-01-01 00:00:00+00' + to_minutes(range) AS VARCHAR) AS "text"
       FROM range(50000)`,
      [],
    );
    const metadata = metadataFrom([timesRelation("main")]);
    for (const spec of STORAGES.filter((s) => s.storage !== "iso-text")) {
      const query = timesQuery("main", call("=", [col(spec.name), lit("2026-01-15", "date")]));
      const compiled = compile(resolve(query, metadata), duckdb.dialect, {
        reportTimeZone: NY,
        sourceTimeZone: NY,
        weekStart: 1,
      });
      const plan = (await duckdb.raw(`EXPLAIN ${compiled.request.text}`, compiled.request.params))
        .map((row) => String(row[1]))
        .join("\n");
      // The scan of the table lists the filter on the bare column.
      expect({ storage: spec.storage, plan }).toEqual({
        storage: spec.storage,
        plan: expect.stringMatching(new RegExp(`Filters:[\\s\\S]*\\b${spec.name}\\s*(>=|=)`)),
      });
      const rows = await run(duckdb, compiled.request, compiled.decoding, {
        reportTimeZone: NY,
        sourceTimeZone: NY,
      });
      // January 15th in New York: 1,440 minutes (the date column holds UTC days).
      expect({ storage: spec.storage, count: rows.length }).toEqual({
        storage: spec.storage,
        count: 1440,
      });
    }
  });

  it("ClickHouse reads only the parts and granules a filter on a stored time needs", async (context) => {
    const clickhouse = engines.find((engine) => engine.id === "clickhouse");
    if (clickhouse === undefined) {
      context.skip();
      return;
    }
    const schema = SCHEMAS.clickhouse as string;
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
      columns: [column("id", "integer", null), column("instant", "datetime", "instant")],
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

  it("read ISO text value by value, each the instant it names (R1)", async () => {
    const texts = [
      "2026-03-08T06:30:00Z",
      "2026-03-08T12:00:00+05:30",
      "2026-03-08T01:30:00-05:00",
      "2026-03-08T06:30:00+0000",
      "2026-03-08T07:30:00.250+00",
      "2026-03-08 01:30:00",
      "2026-03-08T02:30:00",
      "2026-03-08T01:30",
      "2026-03-08",
      "2024-02-29T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-02-30",
      "2026-03-08T24:00:00Z",
      "2026-03-08T06:30:00+15:00",
      "2026-3-8",
      " 2026-03-08T06:30:00Z",
      "0000-01-01T00:00:00Z",
      "not a time",
      "",
      null,
      // Past milliseconds, cut: never rounded into the next day.
      "2026-01-01T23:59:59.999999999Z",
      "2026-01-01T23:59:59.9995Z",
      "2026-03-08T01:30:00.123456789",
      // A line's end after the text: not ISO text (a pattern's `$` may match before it).
      "2026-03-08T06:30:00Z\n",
      "2026-03-08\n",
    ];
    for (const engine of engines) {
      const schema = SCHEMAS[engine.id];
      await engine.create(
        "texts",
        [
          ["id", INTEGER[engine.id]],
          ["text", TEXT[engine.id]],
        ],
        texts.map((text, index) => [index + 1, text]),
      );
      const relation: RelationInfo = {
        schema,
        name: "texts",
        displayName: "Texts",
        columns: [column("id", "integer", null), column("text", "datetime", "iso-text")],
      };
      const metadata = metadataFrom([relation]);
      const read = async (filter?: Expr) => {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema, table: "texts" },
          stages: [
            {
              ...(filter ? { filters: [filter] } : {}),
              fields: [col("id"), col("text")],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const compiled = compile(resolve(query, metadata), engine.dialect, {
          reportTimeZone: "UTC",
          sourceTimeZone: NY,
          weekStart: 1,
        });
        return run(engine, compiled.request, compiled.decoding, {
          reportTimeZone: "UTC",
          sourceTimeZone: NY,
        });
      };
      const expected = texts.map((text, index) => [
        index + 1,
        text === null ? null : parseIsoText(text, NY),
      ]);
      expect({ engine: engine.name, rows: await read() }).toEqual({
        engine: engine.name,
        rows: expected,
      });
      // The first six name 06:30 UTC or 07:30 UTC; a range keeps those of 06:30, and
      // the last but its milliseconds.
      const kept = await read(
        call("time-range", [
          col("text"),
          lit("2026-03-08T06:30:00Z", "datetime"),
          lit("2026-03-08T07:00:00Z", "datetime"),
        ]),
      );
      expect({ engine: engine.name, ids: kept.map((row) => row[0]) }).toEqual({
        engine: engine.name,
        ids: [1, 2, 3, 4, 6, 8, 23],
      });
    }
    // The hand-worked readings behind the expectations.
    const at = (text: string) => new Date(parseIsoText(text, NY) as number).toISOString();
    expect(at("2026-03-08T12:00:00+05:30")).toBe("2026-03-08T06:30:00.000Z");
    expect(at("2026-03-08T07:30:00.250+00")).toBe("2026-03-08T07:30:00.250Z");
    // An unzoned reading is New York's; one its clock skips is the instant after.
    expect(at("2026-03-08 01:30:00")).toBe("2026-03-08T06:30:00.000Z");
    expect(at("2026-03-08T02:30:00")).toBe("2026-03-08T07:30:00.000Z");
    expect(at("2026-03-08")).toBe("2026-03-08T05:00:00.000Z");
    expect(at("2026-01-01T23:59:59.999999999Z")).toBe("2026-01-01T23:59:59.999Z");
    for (const text of ["2026-02-29T00:00:00Z", "2026-02-30", "2026-03-08T24:00:00Z", "2026-3-8"]) {
      expect(parseIsoText(text, NY)).toBeNull();
    }
    for (const text of [
      "2026-03-08T06:30:00+15:00",
      " 2026-03-08T06:30:00Z",
      "0000-01-01T00:00:00Z",
    ]) {
      expect(parseIsoText(text, NY)).toBeNull();
    }
  });
});
