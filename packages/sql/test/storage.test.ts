import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TemporalStorage } from "@novi/core";
import { call, col, lit, metadataFrom, parseIsoText } from "@novi/core";
import { resolve, resolveRelativeTimes } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinDialects, compile, type Dialect } from "../src/index.ts";
import { type Engine, openEngines, run } from "./engines.ts";
import { DATASOURCE, SCHEMAS } from "./fixtures.ts";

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
  for (const dialect of builtinDialects().list()) {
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
    for (const dialect of builtinDialects().list()) {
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
    for (const dialect of builtinDialects().list()) {
      for (const spec of STORAGES) {
        if (dialect.time.ordered.has(spec.storage)) continue;
        const where = whereOf(dialect, spec.storage, filters(spec.name)[0]?.[1] as Expr);
        expect(where).toContain(dialect.quoteIdentifier(spec.name));
      }
    }
    expect(builtinDialects().get("sqlite")?.time.ordered.has("instant")).toBe(false);
    for (const id of ["postgres", "duckdb", "mysql"]) {
      expect(builtinDialects().get(id)?.time.ordered.has("iso-text")).toBe(false);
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
    ];
    for (const engine of engines) {
      const schema = SCHEMAS[engine.id];
      const table = schema === null ? '"texts"' : `"${schema}"."texts"`;
      await engine.raw(`CREATE TABLE ${table} ("id" INTEGER, "text" TEXT)`, []);
      for (const [index, text] of texts.entries()) {
        await engine.raw(
          `INSERT INTO ${table} VALUES (${index + 1}, ${text === null ? "NULL" : `'${text}'`})`,
          [],
        );
      }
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
      expect({ engine: engine.id, rows: await read() }).toEqual({
        engine: engine.id,
        rows: expected,
      });
      // The first six name 06:30 UTC or 07:30 UTC; a range keeps those of 06:30.
      const kept = await read(
        call("time-range", [
          col("text"),
          lit("2026-03-08T06:30:00Z", "datetime"),
          lit("2026-03-08T07:00:00Z", "datetime"),
        ]),
      );
      expect({ engine: engine.id, ids: kept.map((row) => row[0]) }).toEqual({
        engine: engine.id,
        ids: [1, 2, 3, 4, 6, 8],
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
