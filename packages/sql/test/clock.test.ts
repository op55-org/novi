import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TimeUnit } from "@novi/core";
import {
  addUnits,
  call,
  col,
  lit,
  metadataFrom,
  parseTime,
  resolveDateRange,
  shiftBucket,
  startOf,
} from "@novi/core";
import { type RelativeOptions, resolve, resolveRelativeTimes } from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, expectAgreed, forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, descriptorOf, type EngineId, relations, schemaOf } from "./fixtures.ts";

/**
 * Clock changes (R2, R3): instants around both of New York's changes, Lord
 * Howe's half-hour change, and Kolkata, whose offset is a half hour and
 * never changes. Each is stored three ways: as an instant, as epoch
 * milliseconds, and as New York's wall-clock reading. The engines and
 * `packages/core/src/time.ts` are held to the same values: hand-worked ones
 * first, then each other's for every unit.
 */

const NY = "America/New_York";
const LORD_HOWE = "Australia/Lord_Howe";
const KOLKATA = "Asia/Kolkata";
const ZONES = [NY, LORD_HOWE, KOLKATA, "UTC"];
const UNITS: TimeUnit[] = ["minute", "hour", "day", "week", "month", "quarter", "year"];

/** The rows: an instant and New York's reading of it. */
const ROWS: { at: string; wall: string }[] = [
  // 01:30 EST, the last hour before New York springs forward.
  { at: "2026-03-08T06:30:00Z", wall: "2026-03-08 01:30:00" },
  // 03:30 EDT, just after.
  { at: "2026-03-08T07:30:00Z", wall: "2026-03-08 03:30:00" },
  // 01:30 EDT, the first of New York's two 01:30s.
  { at: "2026-11-01T05:30:00Z", wall: "2026-11-01 01:30:00" },
  // 01:30 EST, the second.
  { at: "2026-11-01T06:30:00Z", wall: "2026-11-01 01:30:00" },
  // 01:45 in Lord Howe before its clocks go back half an hour, then 01:45 again after.
  { at: "2026-04-04T14:45:00Z", wall: "2026-04-04 10:45:00" },
  { at: "2026-04-04T15:15:00Z", wall: "2026-04-04 11:15:00" },
  // 00:15 on New Year's Day in Kolkata.
  { at: "2026-12-31T18:45:00Z", wall: "2026-12-31 13:45:00" },
  // A reading New York skips: it stands for the instant after the change, 03:30 EDT.
  { at: "2026-03-08T07:30:00Z", wall: "2026-03-08 02:30:00" },
];
const ids = ROWS.map((_, index) => index + 1);
const instantOf = (row: { at: string }) => Date.parse(row.at);
/** What New York's reading stands for (R2): the first of two, the instant after a skipped one. */
const wallInstantOf = (row: { wall: string }) => parseTime(row.wall, NY) as number;

const iso = (epoch: number) => new Date(epoch).toISOString();
const utc = (text: string) => Date.parse(text);

/** The clock table as the engine reports it: each column of the type it was made with. */
function clockRelation(engine: EngineId): RelationInfo {
  const types = descriptorOf(engine).types;
  const column = (
    name: string,
    baseType: ColumnInfo["baseType"],
    storage: ColumnInfo["temporalStorage"],
    databaseType: string,
  ): ColumnInfo => ({
    name,
    displayName: name,
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage: storage,
    primaryKey: name === "id",
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  });
  return {
    schema: schemaOf(engine),
    name: "clock",
    displayName: "Clock",
    columns: [
      column("id", "integer", null, types.integer),
      column("at", "datetime", "instant", types.instant),
      column("ms", "datetime", "epoch-ms", types.bigint),
      column("wall", "datetime", "local", types.local),
    ],
  };
}

describe("clock buckets, in core", () => {
  it("step one bucket at a time across every change, in core", () => {
    for (const zone of ZONES) {
      for (const unit of UNITS) {
        for (const row of ROWS) {
          const start = startOf(instantOf(row), unit, zone, 1);
          const next = shiftBucket(start, 1, unit, zone, 1);
          // The next bucket starts after this one and holds its own start.
          expect(next).toBeGreaterThan(start);
          expect(startOf(next, unit, zone, 1)).toBe(next);
          expect(startOf(next - 1, unit, zone, 1)).toBe(start);
          expect(shiftBucket(next, -1, unit, zone, 1)).toBe(start);
        }
      }
    }
  });
  it("step over the hour New York skips, both ways", () => {
    // 01:00 EST is followed by 03:00 EDT: the 02:00 bucket holds nothing.
    const one = utc("2026-03-08T06:00:00Z");
    const three = utc("2026-03-08T07:00:00Z");
    expect(shiftBucket(one, 1, "hour", NY)).toBe(three);
    expect(shiftBucket(three, -1, "hour", NY)).toBe(one);
    // Counted on the clock's face, two hours after midnight is the 02:00 bucket, so 03:00.
    expect(iso(shiftBucket(utc("2026-03-08T05:00:00Z"), 2, "hour", NY))).toBe(iso(three));
    expect(iso(shiftBucket(utc("2026-03-08T08:00:00Z"), -2, "hour", NY))).toBe(iso(one));
    // The two 01:00 hours of November 1st are one bucket.
    expect(iso(shiftBucket(utc("2026-11-01T05:00:00Z"), 1, "hour", NY))).toBe(
      "2026-11-01T07:00:00.000Z",
    );
    expect(iso(shiftBucket(utc("2026-11-01T07:00:00Z"), -1, "hour", NY))).toBe(
      "2026-11-01T05:00:00.000Z",
    );
  });
  it("move an hour as a span of the instant across New York's changes", () => {
    // 01:30 EST plus an hour is 03:30 EDT: the clock skips 02:30.
    expect(iso(addUnits(utc("2026-03-08T06:30:00Z"), 1, "hour", NY))).toBe(
      "2026-03-08T07:30:00.000Z",
    );
    // The second 01:30 minus an hour is the first 01:30.
    expect(iso(addUnits(utc("2026-11-01T06:30:00Z"), -1, "hour", NY))).toBe(
      "2026-11-01T05:30:00.000Z",
    );
    // A day after 01:30 EST on March 7th is 01:30 EST on the 8th: 23 hours later on the 8th's clock.
    expect(iso(addUnits(utc("2026-03-07T06:30:00Z"), 1, "day", NY))).toBe(
      "2026-03-08T06:30:00.000Z",
    );
    expect(iso(addUnits(utc("2026-03-08T06:30:00Z"), 1, "day", NY))).toBe(
      "2026-03-09T05:30:00.000Z",
    );
  });
});

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const types = engine.descriptor.types;
      await engine.create(
        "clock",
        [
          ["id", types.integer],
          ["at", types.instant],
          ["ms", types.bigint],
          ["wall", types.local],
        ],
        ROWS.map((row, index) => [index + 1, row.at, instantOf(row), row.wall]),
      );
    }
  });

  const query = (engine: EngineId, stage: StructuredQuery["stages"][number]): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: schemaOf(engine), table: "clock" },
    stages: [stage],
  });

  /** Each engine's rows of a stage on the clock table, read on `zone`'s clock. */
  async function rowsOn(
    engine: Engine,
    stage: StructuredQuery["stages"][number],
    zone: string,
    now?: number,
  ): Promise<Value[][]> {
    const metadata = metadataFrom([...relations(engine.id), clockRelation(engine.id)]);
    let built = query(engine.id, stage);
    if (now !== undefined) built = resolveRelativeTimes(built, now, zone, 1);
    const resolved = resolve(built, metadata);
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: zone, sourceTimeZone: NY, weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, settings);
    return run(engine, compiled.request, compiled.decoding, settings);
  }

  /** The ids a filter keeps, the same on every engine. */
  async function idsWhere(filter: Expr, zone: string, now?: number): Promise<number[]> {
    const found = new Map<string, number[]>();
    for (const engine of engines) {
      const rows = await rowsOn(
        engine,
        { filters: [filter], fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" }] },
        zone,
        now,
      );
      found.set(
        engine.name,
        rows.map((row) => Number(row[0])),
      );
    }
    const [first, ...rest] = [...found.values()];
    for (const [engine, rows] of found) expect({ engine, rows }).toEqual({ engine, rows: first });
    expect(rest.length).toBe(engines.length - 1);
    if (engines[0] !== undefined)
      expectAgreed(engines[0], first, JSON.stringify([filter, zone, now]));
    return first ?? [];
  }

  /** Hand-worked buckets: zone, row, unit, and the bucket's first moment. */
  const BUCKETS: [string, number, TimeUnit, string][] = [
    [NY, 1, "hour", "2026-03-08T06:00:00Z"],
    [NY, 1, "day", "2026-03-08T05:00:00Z"],
    [NY, 1, "week", "2026-03-02T05:00:00Z"],
    [NY, 1, "month", "2026-03-01T05:00:00Z"],
    [NY, 2, "hour", "2026-03-08T07:00:00Z"],
    [NY, 2, "day", "2026-03-08T05:00:00Z"],
    [NY, 3, "hour", "2026-11-01T05:00:00Z"],
    // The two 01:00 hours of the night clocks go back are one bucket.
    [NY, 4, "hour", "2026-11-01T05:00:00Z"],
    [NY, 4, "day", "2026-11-01T04:00:00Z"],
    [NY, 4, "week", "2026-10-26T04:00:00Z"],
    [NY, 4, "quarter", "2026-10-01T04:00:00Z"],
    [NY, 7, "day", "2026-12-31T05:00:00Z"],
    [NY, 7, "year", "2026-01-01T05:00:00Z"],
    [LORD_HOWE, 5, "hour", "2026-04-04T14:00:00Z"],
    // 01:45 after the change is in the same 01:00 bucket, which started at +11:00.
    [LORD_HOWE, 6, "hour", "2026-04-04T14:00:00Z"],
    [LORD_HOWE, 6, "minute", "2026-04-04T15:15:00Z"],
    [LORD_HOWE, 6, "day", "2026-04-04T13:00:00Z"],
    [LORD_HOWE, 5, "month", "2026-03-31T13:00:00Z"],
    [LORD_HOWE, 7, "year", "2026-12-31T13:00:00Z"],
    [KOLKATA, 1, "hour", "2026-03-08T06:30:00Z"],
    [KOLKATA, 1, "day", "2026-03-07T18:30:00Z"],
    [KOLKATA, 7, "hour", "2026-12-31T18:30:00Z"],
    [KOLKATA, 7, "week", "2026-12-27T18:30:00Z"],
    [KOLKATA, 7, "quarter", "2026-12-31T18:30:00Z"],
    [KOLKATA, 7, "year", "2026-12-31T18:30:00Z"],
    ["UTC", 4, "hour", "2026-11-01T06:00:00Z"],
    ["UTC", 4, "day", "2026-11-01T00:00:00Z"],
  ];

  describe("clock buckets", () => {
    it("start where the hand-worked table says, in core and on every engine", async () => {
      for (const [zone, id, unit, expected] of BUCKETS) {
        const row = ROWS[id - 1] as (typeof ROWS)[number];
        expect({ zone, id, unit, core: iso(startOf(instantOf(row), unit, zone, 1)) }).toEqual({
          zone,
          id,
          unit,
          core: iso(utc(expected)),
        });
        for (const engine of engines) {
          const rows = await rowsOn(
            engine,
            {
              filters: [call("=", [col("id"), lit(id)])],
              fields: [call("time-bucket", [col("at")], { unit }) as never],
            },
            zone,
          );
          expect({
            engine: engine.name,
            zone,
            id,
            unit,
            bucket: iso(Number(rows[0]?.[0])),
          }).toEqual({
            engine: engine.name,
            zone,
            id,
            unit,
            bucket: iso(utc(expected)),
          });
        }
      }
    });

    it("agree with core for every unit, zone, and way of storing the time", async () => {
      for (const zone of ZONES) {
        for (const unit of UNITS) {
          const custom = (["at", "ms", "wall"] as const).map((name) => ({
            name: `${name}_bucket`,
            expr: call("time-bucket", [col(name)], { unit }),
          }));
          const expected = ROWS.map((row, index) => [
            index + 1,
            startOf(instantOf(row), unit, zone, 1),
            startOf(instantOf(row), unit, zone, 1),
            startOf(wallInstantOf(row), unit, zone, 1),
          ]);
          for (const engine of engines) {
            const rows = await rowsOn(
              engine,
              {
                custom,
                fields: [col("id")],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
              zone,
            );
            expect({
              engine: engine.name,
              zone,
              unit,
              rows: rows.map((r) => r.map(Number)),
            }).toEqual({
              engine: engine.name,
              zone,
              unit,
              rows: expected,
            });
          }
        }
      }
    });

    it("filter on a bucket as the range of instants it covers", async () => {
      for (const zone of ZONES) {
        for (const unit of UNITS) {
          const starts = [...new Set(ROWS.map((row) => startOf(instantOf(row), unit, zone, 1)))];
          for (const start of starts) {
            const bucket = (name: string) => call("time-bucket", [col(name)], { unit });
            const constant = lit(iso(start), "datetime");
            const inBucket = (instant: number) => startOf(instant, unit, zone, 1) === start;
            const before = (instant: number) => startOf(instant, unit, zone, 1) < start;
            for (const [name, instants] of [
              ["at", ROWS.map(instantOf)],
              ["wall", ROWS.map(wallInstantOf)],
            ] as const) {
              const keep = (test: (instant: number) => boolean) =>
                ids.filter((_, index) => test(instants[index] as number));
              const context = { zone, unit, name, start: iso(start) };
              expect({
                ...context,
                equal: await idsWhere(call("=", [bucket(name), constant]), zone),
                less: await idsWhere(call("<", [bucket(name), constant]), zone),
                atLeast: await idsWhere(call(">=", [bucket(name), constant]), zone),
              }).toEqual({
                ...context,
                equal: keep(inBucket),
                less: keep(before),
                atLeast: keep((instant) => !before(instant)),
              });
            }
          }
        }
      }
    }, 60_000);

    it("add units on the report zone's clock as core does", async () => {
      for (const zone of ZONES) {
        for (const unit of UNITS) {
          for (const amount of [1, -1]) {
            const expected = ROWS.map((row, index) => [
              index + 1,
              addUnits(instantOf(row), amount, unit, zone),
            ]);
            for (const engine of engines) {
              const rows = await rowsOn(
                engine,
                {
                  custom: [
                    { name: "moved", expr: call("time-add", [col("at"), lit(amount)], { unit }) },
                  ],
                  fields: [col("id")],
                  orderBy: [{ by: col("id"), direction: "asc" }],
                },
                zone,
              );
              expect({
                engine: engine.name,
                zone,
                unit,
                amount,
                rows: rows.map((r) => r.map(Number)),
              }).toEqual({ engine: engine.name, zone, unit, amount, rows: expected });
            }
          }
        }
      }
    });
  });

  describe("comparisons near clock changes", () => {
    const CONSTANTS = [
      "2026-03-08T06:00:00Z",
      "2026-03-08T06:30:00Z",
      "2026-03-08T07:00:00Z",
      "2026-03-08T07:30:00Z",
      "2026-11-01T05:30:00Z",
      "2026-11-01T06:00:00Z",
      "2026-11-01T06:30:00Z",
      "2026-04-04T15:00:00Z",
    ];
    const OPERATORS = ["<", "<=", "=", ">=", ">"] as const;
    const test = (op: (typeof OPERATORS)[number], value: number, constant: number) =>
      op === "<"
        ? value < constant
        : op === "<="
          ? value <= constant
          : op === "="
            ? value === constant
            : op === ">="
              ? value >= constant
              : value > constant;

    it("give the same rows on the stored column (optimized) and on its value (plain)", async () => {
      for (const [name, instants] of [
        ["at", ROWS.map(instantOf)],
        ["ms", ROWS.map(instantOf)],
        ["wall", ROWS.map(wallInstantOf)],
      ] as const) {
        for (const text of CONSTANTS) {
          for (const op of OPERATORS) {
            const constant = lit(text, "datetime");
            // `coalesce` hides the column, so the comparison reads its value as an instant.
            const plain = call("coalesce", [col(name), col(name)]);
            const expected = ids.filter((_, index) =>
              test(op, instants[index] as number, utc(text)),
            );
            const context = { name, text, op };
            expect({
              ...context,
              optimized: await idsWhere(call(op, [col(name), constant]), NY),
              plain: await idsWhere(call(op, [plain, constant]), NY),
            }).toEqual({ ...context, optimized: expected, plain: expected });
          }
        }
      }
    }, 60_000);
  });

  describe("relative periods near clock changes", () => {
    const CASES: { now: string; period: RelativeOptions; zone: string }[] = [
      // March 8th in New York has 23 hours.
      {
        now: "2026-03-09T12:00:00Z",
        period: { direction: "last", amount: 1, unit: "day", includeCurrent: false },
        zone: NY,
      },
      // November 1st has 25.
      {
        now: "2026-11-01T12:00:00Z",
        period: { direction: "current", amount: 1, unit: "day", includeCurrent: true },
        zone: NY,
      },
      // During the second 01:00 hour, "this hour" is both of them.
      {
        now: "2026-11-01T06:45:00Z",
        period: { direction: "current", amount: 1, unit: "hour", includeCurrent: true },
        zone: NY,
      },
      {
        now: "2026-11-01T06:45:00Z",
        period: { direction: "last", amount: 1, unit: "hour", includeCurrent: false },
        zone: NY,
      },
      {
        now: "2026-04-04T15:20:00Z",
        period: { direction: "current", amount: 1, unit: "hour", includeCurrent: true },
        zone: LORD_HOWE,
      },
      {
        now: "2027-01-01T00:00:00Z",
        period: { direction: "last", amount: 1, unit: "year", includeCurrent: false },
        zone: KOLKATA,
      },
    ];

    it("cover the buckets core says, on every engine", async () => {
      for (const { now, period, zone } of CASES) {
        const range = resolveDateRange({ type: "relative", ...period }, utc(now), zone, 1);
        const expected = ids.filter((_, index) => {
          const instant = instantOf(ROWS[index] as (typeof ROWS)[number]);
          return (
            (range.from === null || instant >= range.from) &&
            (range.to === null || instant < range.to)
          );
        });
        const filter = call("time-relative", [col("at")], period as never);
        expect({ now, period, zone, ids: await idsWhere(filter, zone, utc(now)) }).toEqual({
          now,
          period,
          zone,
          ids: expected,
        });
      }
      // The hand-worked answers behind the cases above.
      const cover = (now: string, period: RelativeOptions, zone: string) => {
        const range = resolveDateRange({ type: "relative", ...period }, utc(now), zone, 1);
        return [iso(range.from as number), iso(range.to as number)];
      };
      expect(cover(CASES[0]!.now, CASES[0]!.period, NY)).toEqual([
        "2026-03-08T05:00:00.000Z",
        "2026-03-09T04:00:00.000Z",
      ]);
      expect(cover(CASES[1]!.now, CASES[1]!.period, NY)).toEqual([
        "2026-11-01T04:00:00.000Z",
        "2026-11-02T05:00:00.000Z",
      ]);
      expect(cover(CASES[2]!.now, CASES[2]!.period, NY)).toEqual([
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T07:00:00.000Z",
      ]);
      expect(cover(CASES[3]!.now, CASES[3]!.period, NY)).toEqual([
        "2026-11-01T04:00:00.000Z",
        "2026-11-01T05:00:00.000Z",
      ]);
    });
  });
});
