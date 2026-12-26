import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery, TimeUnit } from "@novi/core";
import {
  addUnits,
  bucketEnd,
  bucketIsSpan,
  call,
  col,
  formatDay,
  formatLocal,
  lit,
  metadataFrom,
  parseTime,
  resolveDateRange,
  shiftBucket,
  startOf,
  zonedParts,
} from "@novi/core";
import { drills, resolve, resolveRelativeTimes } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, tryCompile } from "../src/index.ts";
import { type Engine, expectAgreed, forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, descriptorOf, type EngineId, relations, schemaOf } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Wall-clock readings and time arithmetic in zones whose changes are not an
 * hour: Troll's two hours, Lord Howe's half hour, and Apia's move across the
 * date line, which skipped December 30th 2011. `packages/core/src/time.ts`
 * is the oracle: a reading means what `parseTime` reads it as (R2), and a
 * time moved by units lands where `addUnits` moves it.
 */

const NY = "America/New_York";
const TROLL = "Antarctica/Troll";
const LORD_HOWE = "Australia/Lord_Howe";
const APIA = "Pacific/Apia";

/** Readings around each zone's changes; every zone reads every row. */
const WALLS: Record<string, string[]> = {
  [TROLL]: [
    // Clocks go forward two hours at 01:00: 01:00 to 02:59 are skipped.
    "2026-03-29 00:59:59",
    "2026-03-29 01:00:00",
    "2026-03-29 02:00:00",
    "2026-03-29 02:59:59",
    "2026-03-29 03:00:00",
    // Clocks go back two hours at 03:00: 01:00 to 02:59 are shown twice.
    "2026-10-25 00:59:59",
    "2026-10-25 01:00:00",
    "2026-10-25 02:30:00",
    "2026-10-25 02:59:59",
    "2026-10-25 03:00:00",
  ],
  [LORD_HOWE]: [
    // Forward half an hour at 02:00.
    "2026-10-04 01:59:59",
    "2026-10-04 02:00:00",
    "2026-10-04 02:15:00",
    "2026-10-04 02:30:00",
    // Back half an hour at 02:00: 01:30 to 01:59 are shown twice.
    "2026-04-05 01:29:59",
    "2026-04-05 01:30:00",
    "2026-04-05 01:45:00",
    "2026-04-05 02:00:00",
  ],
  [APIA]: [
    // From 23:59:59 on the 29th to midnight on the 31st.
    "2011-12-29 23:59:59",
    "2011-12-30 00:00:00",
    "2011-12-30 12:00:00",
    "2011-12-31 00:00:00",
  ],
  [NY]: [
    "2026-03-08 01:30:00",
    "2026-03-08 02:30:00",
    "2026-03-08 03:15:00",
    "2026-11-01 01:30:00",
  ],
};
const ZONES = Object.keys(WALLS);
const READINGS = Object.values(WALLS).flat();
const UNITS: TimeUnit[] = ["minute", "hour", "day", "week", "month", "quarter", "year"];

/** Instants near each zone's changes: the instants of its readings, and a minute either side. */
const MOMENTS = [
  ...new Set(
    ZONES.flatMap((zone) =>
      (WALLS[zone] as string[]).flatMap((wall) => {
        const at = parseTime(wall, zone) as number;
        return [at - 60_000, at, at + 60_000];
      }),
    ),
  ),
].sort((a, b) => a - b);

/**
 * Instants either side of changes that split a bucket or skip its first
 * reading: Chatham's clock goes back from 03:45 to 02:45 and forward from
 * 02:45 to 03:45; St John's went back from 00:01 to 23:01 the day before,
 * and forward from 00:01 to 01:01, in 2009.
 */
const CHATHAM = "Pacific/Chatham";
const ST_JOHNS = "America/St_Johns";
const SPLITS: Record<string, number[]> = {
  [CHATHAM]: [Date.parse("2026-04-04T14:00:00Z"), Date.parse("2026-09-26T14:00:00Z")],
  [ST_JOHNS]: [Date.parse("2009-11-01T02:31:00Z"), Date.parse("2009-04-05T03:31:00Z")],
};
/**
 * Why the engine cannot be held to core's readings of a zone's changes,
 * where it cannot: it reads them by a clock of its own
 * (`Differences.ownClock`; ClickHouse keeps one change a day and does not
 * move a day's readings back across midnight, so St John's 2009 changes
 * are an hour late in it: 02:31Z reads 00:01, not 23:01).
 */
const ownClock = (engine: Engine, zone: string): string | undefined => {
  const own = engine.descriptor.differences.ownClock;
  return own?.zones.includes(zone) === true ? own.why : undefined;
};

/** Whether the engine's server converts an instant in a named zone (`Differences.zoneRange`). */
const converts = (engine: Engine, at: number): boolean => {
  const range = engine.descriptor.differences.zoneRange?.range;
  return range === undefined || (at >= range[0] && at <= range[1]);
};

const SPLIT_INSTANTS = [
  ...new Set(
    Object.values(SPLITS)
      .flat()
      .flatMap((change) =>
        [-125, -75, -61, -60, -45, -16, -15, -1, 0, 1, 14, 15, 16, 30, 45, 59, 60, 61, 75, 125].map(
          (minutes) => change + minutes * 60_000,
        ),
      ),
  ),
].sort((a, b) => a - b);

/**
 * Changes that skip a bucket's first reading, and the units whose bucket
 * holding the change starts at it (R3): Chatham's 03:00 hour lies 15
 * minutes into the change from 02:45 to 03:45, Goose Bay's 02:00 hour 119
 * minutes into the change from 00:01 to 02:01 in 1988, and Toronto's day
 * and week of 31 March 1919 30 minutes into the change from 23:30 to 00:30;
 * Kathmandu's year, quarter, month, and day of 1986 start with the change
 * from 00:00 to 00:15. The zone database has no month, quarter, or year
 * whose first reading lies part of the way into a change.
 */
const SKIPS: { zone: string; change: number }[] = [
  { zone: CHATHAM, change: Date.parse("2026-09-26T14:00:00Z") },
  // A minute past midnight, like St John's of 2009.
  { zone: "America/Goose_Bay", change: Date.parse("1988-04-03T04:01:00Z") },
  // Before 1970, and across midnight.
  { zone: "America/Toronto", change: Date.parse("1919-03-31T04:30:00Z") },
  { zone: "Asia/Kathmandu", change: Date.parse("1985-12-31T18:30:00Z") },
];

/**
 * Why an engine cannot hold a change of `SKIPS` and its readings, where it
 * cannot: it reads the zone by its own clock, or does not convert the
 * instant in a named zone.
 */
const skipped = (engine: Engine, { zone, change }: (typeof SKIPS)[number]): string | undefined =>
  ownClock(engine, zone) ??
  (converts(engine, change) ? undefined : engine.descriptor.differences.zoneRange?.why);
/** The change itself, and ten minutes either side of it. */
const SKIP_INSTANTS = SKIPS.flatMap(({ change }) =>
  [-10, 0, 10].map((minutes) => change + minutes * 60_000),
);

const iso = (epoch: number) => new Date(epoch).toISOString();
const instant = (epoch: number) => lit(iso(epoch), "datetime");

/** The engine's types of an identifier, an instant, and a wall-clock reading. */
const typesOf = (engine: Engine) => ({
  id: engine.descriptor.types.integer,
  at: engine.descriptor.types.instant,
  wall: engine.descriptor.types.local,
});

/**
 * A table of an id and one time, `column`, as the engine reports it: the
 * time of the engine's type `kind`, the one the table was made with.
 */
function relation(
  engine: EngineId,
  name: string,
  column: "at" | "wall",
  kind: "instant" | "wideInstant" | "local",
): RelationInfo {
  const types = descriptorOf(engine).types;
  const info = (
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
    name,
    displayName: name,
    columns: [
      info("id", "integer", null, types.integer),
      info(column, "datetime", column === "at" ? "instant" : "local", types[kind]),
    ],
  };
}

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const types = typesOf(engine);
      await engine.create(
        "walls",
        [
          ["id", types.id],
          ["wall", types.wall],
        ],
        READINGS.map((wall, index) => [index + 1, wall]),
      );
      await engine.create(
        "moments",
        [
          ["id", types.id],
          ["at", types.at],
        ],
        MOMENTS.map((at, index) => [index + 1, iso(at)]),
      );
      await engine.create(
        "splits",
        [
          ["id", types.id],
          ["at", types.at],
        ],
        SPLIT_INSTANTS.map((at, index) => [index + 1, iso(at)]),
      );
      await engine.create(
        "skips",
        [
          ["id", types.id],
          ["at", types.at],
        ],
        // Missing where the engine cannot hold the change (`skipped`).
        SKIP_INSTANTS.map((at, index) => {
          const skip = SKIPS[Math.floor(index / 3)];
          return [index + 1, skip === undefined || skipped(engine, skip) ? null : iso(at)];
        }),
      );
    }
  });

  type Table =
    | "walls"
    | "moments"
    | "splits"
    | "skips"
    | "edges"
    | "edgeat"
    | "edgewest"
    | "edgeeast";

  const metadataOn = (engine: EngineId) =>
    metadataFrom([
      ...relations(engine),
      relation(engine, "walls", "wall", "local"),
      relation(engine, "moments", "at", "instant"),
      relation(engine, "splits", "at", "instant"),
      relation(engine, "skips", "at", "instant"),
      relation(engine, "edges", "wall", "local"),
      relation(engine, "edgeat", "at", "wideInstant"),
      relation(engine, "edgewest", "wall", "local"),
      relation(engine, "edgeeast", "wall", "local"),
    ]);

  /** Each engine's rows of a stage on `table`, with the wall clock on `zone` and the report on `report`. */
  async function rowsOn(
    engine: Engine,
    table: Table,
    stage: StructuredQuery["stages"][number] | StructuredQuery,
    zone: string,
    report: string,
  ): Promise<Value[][]> {
    const metadata = metadataOn(engine.id);
    const query: StructuredQuery =
      "type" in stage
        ? stage
        : {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table },
            stages: [stage],
          };
    const resolved = resolve(query, metadata);
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: report, sourceTimeZone: zone, weekStart: 1 as const };
    // A planner that copies shared parts into their uses is asked for fewer outputs at a time.
    const [only, ...later] = query.stages;
    if (engine.dialect.mergesSubqueries === true && only !== undefined && later.length === 0) {
      const { custom = [], fields = [] } = only;
      if (custom.length > 1 && !tryCompile(resolved, engine.dialect, settings).ok) {
        const apart: Value[][][] = [];
        for (const one of custom) {
          const own = fields.filter((f) => f.type !== "custom" || f.name === one.name);
          const part = { ...query, stages: [{ ...only, custom: [one], fields: own }] };
          apart.push(await rowsOn(engine, table, part, zone, report));
        }
        const [first = [], ...rest] = apart;
        return first.map((row, index) => [
          ...row,
          ...rest.map((rows) => rows[index]?.at(-1) ?? null),
        ]);
      }
    }
    const compiled = compile(resolved, engine.dialect, settings);
    return run(engine, compiled.request, compiled.decoding, settings);
  }

  /** Why `engine` refuses a stage on `table` before it runs, or nothing when it compiles. */
  function refusedOn(
    engine: Engine,
    table: Table,
    stage: StructuredQuery["stages"][number],
    zone: string,
  ): string[] {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: schemaOf(engine.id), table },
      stages: [stage],
    };
    const resolved = resolve(query, metadataOn(engine.id));
    const settings = { reportTimeZone: zone, sourceTimeZone: zone, weekStart: 1 as const };
    const result = tryCompile(resolved, engine.dialect, settings);
    return result.ok ? [] : result.diagnostics.map((diagnostic) => diagnostic.message);
  }

  /** The same rows from every engine, numbers as numbers. */
  async function everywhere(
    table: Table,
    stage: StructuredQuery["stages"][number] | ((engine: EngineId) => StructuredQuery),
    zone: string,
    report = "UTC",
  ): Promise<number[][]> {
    const found: { engine: string; rows: number[][] }[] = [];
    for (const engine of engines) {
      const asked = typeof stage === "function" ? stage(engine.id) : stage;
      const rows = await rowsOn(engine, table, asked, zone, report);
      found.push({ engine: engine.name, rows: rows.map((row) => row.map(Number)) });
    }
    const first = found[0]?.rows ?? [];
    for (const each of found) expect(each).toEqual({ engine: each.engine, rows: first });
    const question = [table, typeof stage === "function" ? "" : stage, zone, report];
    if (engines[0] !== undefined) expectAgreed(engines[0], first, JSON.stringify(question));
    return first;
  }

  const byId = { fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" as const }] };

  const unchanged = (expr: Expr) => call("time-add", [expr, lit(0)], { unit: "minute" });

  describe("wall-clock readings in zones whose changes are not an hour (R2)", () => {
    it("read each reading as the instant core reads it", async () => {
      for (const zone of ZONES) {
        // The column as it is, which is sent out as a reading, and as the engine reads it.
        const rows = await everywhere(
          "walls",
          {
            ...byId,
            fields: [col("id"), col("wall")],
            custom: [{ name: "at", expr: unchanged(col("wall")) }],
          },
          zone,
        );
        expect({ zone, rows }).toEqual({
          zone,
          rows: READINGS.map((wall, index) => {
            const at = parseTime(wall, zone) as number;
            return [index + 1, at, at];
          }),
        });
      }
    });

    it("move each reading on its own zone's clock as core moves the instant it stands for", async () => {
      const moved = (amount: number, unit: TimeUnit) =>
        call("time-add", [col("wall"), lit(amount)], { unit });
      const custom = (exprs: Record<string, Expr>) => ({
        ...byId,
        fields: [
          col("id"),
          ...Object.keys(exprs).map((name) => ({ type: "custom" as const, name })),
        ],
        custom: Object.entries(exprs).map(([name, expr]) => ({ name, expr })),
      });
      for (const zone of ZONES) {
        const instants = READINGS.map((wall) => parseTime(wall, zone) as number);
        // Read by one function, the column is read as that function reads it;
        // by several, as one instant they share.
        const alone = await everywhere("walls", custom({ day: moved(1, "day") }), zone, zone);
        const shared = await everywhere(
          "walls",
          custom({
            day: moved(1, "day"),
            month: moved(-1, "month"),
            hour: call("time-part", [col("wall")], { part: "hour-of-day" }),
          }),
          zone,
          zone,
        );
        expect({ zone, alone, shared }).toEqual({
          zone,
          alone: instants.map((at, index) => [index + 1, addUnits(at, 1, "day", zone)]),
          shared: instants.map((at, index) => [
            index + 1,
            addUnits(at, 1, "day", zone),
            addUnits(at, -1, "month", zone),
            zonedParts(at, zone).hour,
          ]),
        });
      }
    });

    it("compare readings with instants the same on the stored column and on its value", async () => {
      for (const zone of ZONES) {
        const instants = READINGS.map((wall) => parseTime(wall, zone) as number);
        const constants = [
          ...new Set((WALLS[zone] as string[]).map((wall) => parseTime(wall, zone) as number)),
        ];
        for (const constant of constants) {
          for (const op of ["<", "<=", "=", ">=", ">"] as const) {
            const holds = (at: number) =>
              op === "<"
                ? at < constant
                : op === "<="
                  ? at <= constant
                  : op === "="
                    ? at === constant
                    : op === ">="
                      ? at >= constant
                      : at > constant;
            const expected = instants.flatMap((at, index) => (holds(at) ? [[index + 1]] : []));
            const context = { zone, op, constant: iso(constant) };
            const stored = await everywhere(
              "walls",
              { ...byId, filters: [call(op, [col("wall"), instant(constant)])] },
              zone,
            );
            const computed = await everywhere(
              "walls",
              { ...byId, filters: [call(op, [unchanged(col("wall")), instant(constant)])] },
              zone,
            );
            expect({ ...context, stored, computed }).toEqual({
              ...context,
              stored: expected,
              computed: expected,
            });
          }
        }
      }
    }, 120_000);

    it("order, and take the least and greatest of, readings by their instants", async () => {
      // In New York 02:30 on March 8th is skipped and stands for 03:30 EDT, after 03:15.
      const rows = READINGS.map((wall, index) => ({
        id: index + 1,
        at: parseTime(wall, NY) as number,
      }));
      const ordered = [...rows].sort((a, b) => a.at - b.at || a.id - b.id).map((row) => [row.id]);
      expect(
        await everywhere(
          "walls",
          {
            fields: [col("id")],
            orderBy: [
              { by: col("wall"), direction: "asc" },
              { by: col("id"), direction: "asc" },
            ],
          },
          NY,
          NY,
        ),
      ).toEqual(ordered);
      // Grouped by the reading, the groups come in the order of their instants too.
      const groups = [...new Set(rows.map((row) => row.at))].sort((a, b) => a - b);
      expect(
        await everywhere(
          "walls",
          {
            breakouts: [{ name: "wall", expr: col("wall") }],
            aggregations: [{ name: "count", expr: call("count", []) }],
            orderBy: [{ by: { type: "output", name: "wall" }, direction: "asc" }],
          },
          NY,
          NY,
        ),
      ).toEqual(groups.map((at) => [at, rows.filter((row) => row.at === at).length]));
      const ats = rows.map((row) => row.at);
      expect(
        await everywhere(
          "walls",
          {
            aggregations: [
              { name: "least", expr: call("min", [col("wall")]) },
              { name: "greatest", expr: call("max", [col("wall")]) },
            ],
          },
          NY,
          NY,
        ),
      ).toEqual([[Math.min(...ats), Math.max(...ats)]]);
      // The skipped 02:30 is after 03:15, so "between 03:00 and 03:20" leaves it out.
      const from = parseTime("2026-03-08 03:00:00", NY) as number;
      const to = parseTime("2026-03-08 03:20:00", NY) as number;
      expect(
        await everywhere(
          "walls",
          { ...byId, filters: [call("between", [col("wall"), instant(from), instant(to)])] },
          NY,
          NY,
        ),
      ).toEqual(rows.filter((row) => row.at >= from && row.at <= to).map((row) => [row.id]));
    });
  });

  describe("time arithmetic in zones whose changes are not an hour", () => {
    it("moves times as core does, one unit and chains of them", async () => {
      const random = mulberry32(20261206);
      for (const zone of ZONES) {
        const chains: { name: string; steps: [number, TimeUnit][] }[] = [];
        for (const unit of UNITS) {
          for (const amount of [1, -1, 2])
            chains.push({ name: `c${chains.length}`, steps: [[amount, unit]] });
        }
        for (let index = 0; index < 12; index++) {
          const steps: [number, TimeUnit][] = [];
          const length = between(random, 2, 4);
          for (let step = 0; step < length; step++) {
            steps.push([between(random, -3, 3), pick(random, UNITS)]);
          }
          chains.push({ name: `c${chains.length}`, steps });
        }
        // Long chains: each move a step of its own, computed once.
        for (const length of [5, 10]) {
          const steps: [number, TimeUnit][] = [];
          for (let step = 0; step < length; step++) {
            steps.push([between(random, -3, 3), pick(random, UNITS)]);
          }
          chains.push({ name: `c${chains.length}`, steps });
        }
        const expr = (steps: [number, TimeUnit][]): Expr =>
          steps.reduce<Expr>(
            (moved, [amount, unit]) => call("time-add", [moved, lit(amount)], { unit }),
            col("at"),
          );
        // A chain a statement, each move computed once in a subquery of its
        // own (`share.ts`) that the dialect's fence keeps apart, so no chain is
        // too large to run. Where the planner merges the subqueries back
        // (`Dialect.mergesSubqueries`), a chain of three moves (or of
        // `Differences.longestMove`) answers, and a longer one answers or is
        // refused before it runs, in the person's words.
        for (const chain of chains) {
          const some = [chain];
          const stage = {
            custom: some.map((chain) => ({ name: chain.name, expr: expr(chain.steps) })),
            fields: [col("id")],
            orderBy: [{ by: col("id"), direction: "asc" as const }],
          };
          const refusing = new Set<EngineId>();
          for (const engine of engines) {
            const refused = refusedOn(engine, "moments", stage, zone);
            if (refused.length === 0) continue;
            refusing.add(engine.id);
            expect({ engine: engine.id, steps: chain.steps.length, refused }).toEqual({
              engine: engine.id,
              steps: expect.toSatisfy(
                (steps: number) =>
                  steps > (engine.descriptor.differences.longestMove?.moves ?? 3) &&
                  engine.dialect.mergesSubqueries === true,
              ),
              refused: [
                `This question's formulas build on each other too deeply for ${engine.dialect.displayName} to compute. Use fewer steps in one formula, or compute part of it in a custom column of a step before.`,
              ],
            });
          }
          // A chain refused before it runs has no rows to compare: the refusal is its answer.
          if (refusing.size > 0) continue;
          const rows = await everywhere("moments", stage, zone, zone);
          for (const [index, row] of rows.entries()) {
            const at = MOMENTS[index] as number;
            const differ = some.flatMap((chain, column) => {
              const core = chain.steps.reduce(
                (moved, [amount, unit]) => addUnits(moved, amount, unit, zone),
                at,
              );
              const got = row[column + 1] as number;
              return got === core ? [] : [{ steps: chain.steps, got: iso(got), core: iso(core) }];
            });
            expect({ zone, at: iso(at), differ }).toEqual({ zone, at: iso(at), differ: [] });
          }
        }
      }
    }, 120_000);
  });

  describe("time buckets in zones whose changes are not an hour", () => {
    it("are one span unless a change sends readings back across one of their edges", () => {
      const back = parseTime("2026-10-25 02:30:00", TROLL) as number;
      expect(bucketIsSpan(back, "hour", TROLL)).toBe(false);
      expect(bucketIsSpan(back, "day", TROLL)).toBe(true);
      // Back an hour, from 03:45 to 02:45: across 03:00, though by less than an hour lasts.
      const chatham = parseTime("2026-04-05 02:15:00", CHATHAM) as number;
      expect(bucketIsSpan(chatham, "hour", CHATHAM)).toBe(false);
      expect(bucketIsSpan(chatham + 3_600_000, "hour", CHATHAM)).toBe(false);
      expect(bucketIsSpan(chatham - 3_600_000, "hour", CHATHAM)).toBe(true);
      // Back from 00:01 to 23:01 the day before: across midnight.
      const stJohns = parseTime("2009-10-31 23:30:00", ST_JOHNS) as number;
      expect(bucketIsSpan(stJohns, "day", ST_JOHNS)).toBe(false);
      expect(bucketIsSpan(stJohns, "month", ST_JOHNS)).toBe(false);
      expect(bucketIsSpan(stJohns, "year", ST_JOHNS)).toBe(true);
      const lordHowe = parseTime("2026-04-05 01:45:00", LORD_HOWE) as number;
      expect(bucketIsSpan(lordHowe, "hour", LORD_HOWE)).toBe(true);
      const newYork = parseTime("2026-11-01 01:30:00", NY) as number;
      expect(bucketIsSpan(newYork, "hour", NY)).toBe(true);
    });

    it("hold each instant in the bucket core puts it in, and a bucket's filter selects its rows", async () => {
      const random = mulberry32(42);
      for (const zone of ZONES) {
        for (const unit of UNITS) {
          const bucket = call("time-bucket", [col("at")], { unit });
          const context = { zone, unit };
          const starts = (
            await everywhere(
              "moments",
              {
                custom: [{ name: "b", expr: bucket }],
                fields: [col("id")],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
              zone,
              zone,
            )
          ).map((row) => row[1] as number);
          const expected = MOMENTS.map((at) => startOf(at, unit, zone, 1));
          expect({ ...context, starts }).toEqual({ ...context, starts: expected });
          const distinct = [...new Set(expected)];
          for (let pickIndex = 0; pickIndex < Math.min(6, distinct.length); pickIndex++) {
            const start = pick(random, distinct);
            const counted = MOMENTS.flatMap((_, index) =>
              expected[index] === start ? [[index + 1]] : [],
            );
            const each = { ...context, start: iso(start) };
            const filtered = await everywhere(
              "moments",
              { ...byId, filters: [call("=", [bucket, instant(start)])] },
              zone,
              zone,
            );
            expect({ ...each, filtered }).toEqual({ ...each, filtered: counted });
            // As a drill from a click on the bucket writes it (`@novi/query`): the instants
            // from its start to its end. That is the bucket's rows where each bucket is one
            // span (R3); where the clock goes back by more than a bucket lasts, it is not.
            if (!bucketIsSpan(start, unit, zone)) continue;
            const clicked = await everywhere(
              "moments",
              {
                ...byId,
                filters: [
                  call("time-range", [
                    col("at"),
                    instant(start),
                    instant(bucketEnd(start, unit, zone)),
                  ]),
                ],
              },
              zone,
              zone,
            );
            expect({ ...each, clicked }).toEqual({ ...each, clicked: counted });
          }
        }
      }
    }, 300_000);
  });

  describe("times outside the range a server converts", () => {
    /** UTC readings far from today, each early on a day, so New York's day is the one before. */
    const FAR = ["1960-06-15 02:00:00", "2000-06-15 02:00:00", "2050-06-15 02:00:00"];
    it("read in a named zone as missing, never by UTC's clock", async () => {
      for (const engine of engines) {
        const types = typesOf(engine);
        await engine.create(
          "far",
          [
            ["id", types.id],
            ["wall", types.wall],
          ],
          FAR.map((wall, index) => [index + 1, wall]),
        );
        const metadata = metadataFrom([relation(engine.id, "far", "wall", "local")]);
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table: "far" },
            stages: [
              {
                ...byId,
                custom: [
                  { name: "day", expr: call("time-bucket", [col("wall")], { unit: "day" }) },
                ],
                fields: [col("id"), { type: "custom", name: "day" }],
              },
            ],
          },
          metadata,
        );
        expect(resolved.diagnostics).toEqual([]);
        const settings = { reportTimeZone: NY, sourceTimeZone: "UTC", weekStart: 1 as const };
        const compiled = compile(resolved, engine.dialect, settings);
        const rows = await run(engine, compiled.request, compiled.decoding, settings);
        // Outside the range the engine converts in a named zone (`Differences.zoneRange`), missing.
        const converted = FAR.map((wall) => converts(engine, parseTime(wall, "UTC") as number));
        expect({
          engine: engine.name,
          rows: rows.map((row) => row.map((v) => (v === null ? null : Number(v)))),
        }).toEqual({
          engine: engine.name,
          rows: FAR.map((wall, index) => [
            index + 1,
            converted[index] ? startOf(parseTime(wall, "UTC") as number, "day", NY, 1) : null,
          ]),
        });
      }
    });
  });

  describe("times near the ends of the range a server converts", () => {
    const FIRST = Date.parse("1970-01-01T00:00:01Z");
    /**
     * The ends of the range the engine converts in a named zone
     * (`Differences.zoneRange`); an engine that converts every instant here is
     * asked at MariaDB's, and one with no first at MariaDB's first.
     */
    const ends = (engine: Engine): [number, number] => {
      const [low, high] = engine.descriptor.differences.zoneRange?.range ?? [
        FIRST,
        Date.parse("2038-01-19T03:14:07.999Z"),
      ];
      return [Number.isFinite(low) ? low : FIRST, high];
    };
    const HOUR = 3_600_000;
    /** Within two days of an end, either side. */
    const AROUND = [
      -47 * HOUR,
      -24 * HOUR,
      -12 * HOUR,
      -HOUR,
      -1000,
      0,
      1000,
      HOUR,
      12 * HOUR,
      24 * HOUR,
      47 * HOUR,
    ];
    /** A data source's zone and a report's, west and east of UTC. */
    const PAIRS: [string, string][] = [
      [NY, "Europe/Berlin"],
      ["Europe/Berlin", NY],
      ["Asia/Tokyo", "Pacific/Honolulu"],
      ["Pacific/Honolulu", "Asia/Tokyo"],
    ];

    it("read a reading inside the range as core does, and only one outside it as missing", async () => {
      for (const engine of engines) {
        const [first, last] = ends(engine);
        const instants = [first, last].flatMap((end) => AROUND.map((step) => end + step));
        const rows = PAIRS.flatMap(([source], pair) =>
          instants.map((at, index) => [
            pair * 100 + index + 1,
            formatLocal(at, source).replace("T", " "),
          ]),
        );
        const types = typesOf(engine);
        await engine.create(
          "edges",
          [
            ["id", types.id],
            ["wall", types.wall],
          ],
          rows,
        );
        for (const [pair, [source, report]] of PAIRS.entries()) {
          const got = await rowsOn(
            engine,
            "edges",
            {
              ...byId,
              filters: [call("between", [col("id"), lit(pair * 100 + 1), lit(pair * 100 + 99)])],
              custom: [
                // The reading as an instant, read on the report zone's clock, and its day there.
                {
                  name: "instant",
                  expr: call("time-add", [col("wall"), lit(0)], { unit: "minute" }),
                },
                {
                  name: "reading",
                  expr: call("time-add", [col("wall"), lit(0)], { unit: "day" }),
                },
                { name: "day", expr: call("time-bucket", [col("wall")], { unit: "day" }) },
              ],
              fields: [
                col("id"),
                { type: "custom", name: "instant" },
                { type: "custom", name: "reading" },
                { type: "custom", name: "day" },
              ],
            },
            source,
            report,
          );
          const expected = instants.map((at, index) => {
            const inside = converts(engine, at);
            return [
              pair * 100 + index + 1,
              ...(inside
                ? [iso(at), iso(at), iso(startOf(at, "day", report, 1))]
                : [null, null, null]),
            ];
          });
          expect({
            engine: engine.name,
            source,
            report,
            rows: got.map((row) =>
              row.map((value, column) =>
                column === 0 ? Number(value) : value === null ? null : iso(Number(value)),
              ),
            ),
          }).toEqual({
            engine: engine.name,
            source,
            report,
            rows: expected,
          });
        }
      }
    });

    /** Instants stored as instants, in the type of the widest range the engine holds. */
    const instantType = (engine: Engine) => engine.descriptor.types.wideInstant;
    const REPORTS = ["Europe/Berlin", NY, "Asia/Tokyo", "Pacific/Honolulu"];

    /** The rows of a stage on `table`, its times read on `source`'s clock and reported on `report`'s. */
    const edgeRows = async (
      engine: Engine,
      table: "edgeat" | "edgewest" | "edgeeast",
      stage: Stage,
      source: string,
      report: string,
    ) =>
      (
        await rowsOn(
          engine,
          table,
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table },
            stages: [stage],
          },
          source,
          report,
        )
      ).map((row) => row.map((value) => (value === null ? null : Number(value))));

    /**
     * Days near the ends filtered, clicked, and joined on, against core's
     * days with the times the engine does not convert missing: the column
     * `column` of `table` holds `instants` (as instants, or as readings of
     * `source`'s clock).
     */
    async function daysHold(
      engine: Engine,
      table: "edgeat" | "edgewest" | "edgeeast",
      column: string,
      instants: number[],
      source: string,
      report: string,
    ): Promise<void> {
      const day = call("time-bucket", [col(column)], { unit: "day" });
      const shown = instants.map((at) =>
        converts(engine, at) ? startOf(at, "day", report, 1) : null,
      );
      const ids = (holds: (bucket: number) => boolean) =>
        shown.flatMap((bucket, index) => (bucket !== null && holds(bucket) ? [[index + 1]] : []));
      const days = [...new Set(instants.map((at) => startOf(at, "day", report, 1)))];
      for (const start of days) {
        const context = { engine: engine.id, table, source, report, day: iso(start) };
        for (const [op, constant, holds] of [
          ["=", instant(start), (bucket: number) => bucket === start],
          [">=", instant(start), (bucket: number) => bucket >= start],
          ["<", instant(start), (bucket: number) => bucket < start],
          ["=", lit(formatDay(start, report), "date"), (bucket: number) => bucket === start],
        ] as const) {
          const rows = await edgeRows(
            engine,
            table,
            { ...byId, filters: [call(op, [day, constant])] },
            source,
            report,
          );
          expect({ ...context, op, constant, rows }).toEqual({
            ...context,
            op,
            constant,
            rows: ids(holds),
          });
        }
        // A click on the day's bar, and the rows behind it.
        const summary: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: schemaOf(engine.id), table },
          stages: [
            {
              breakouts: [{ name: "b", expr: day }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
          ],
        };
        const behind = drills(
          summary,
          [{ column: "b", from: start, to: bucketEnd(start, "day", report) }],
          metadataOn(engine.id),
          { timeZone: report },
        ).find((drill) => drill.kind === "underlying")?.query as StructuredQuery;
        const clicked = await edgeRows(
          engine,
          table,
          { ...(behind.stages[0] as Stage), ...byId },
          source,
          report,
        );
        expect({ ...context, clicked }).toEqual({
          ...context,
          clicked: ids((bucket) => bucket === start),
        });
      }
      // Each row joined to the rows of its day: never through a missing day.
      const joined = await edgeRows(
        engine,
        table,
        {
          joins: [
            {
              alias: "o",
              source: { type: "table", schema: schemaOf(engine.id), table },
              strategy: "inner",
              on: call("=", [
                day,
                call("time-bucket", [{ type: "column", name: column, join: "o" }], {
                  unit: "day",
                }),
              ]),
            },
          ],
          fields: [col("id"), { type: "column", name: "id", join: "o" }],
          orderBy: [
            { by: col("id"), direction: "asc" },
            { by: { type: "column", name: "id", join: "o" }, direction: "asc" },
          ],
        },
        source,
        report,
      );
      expect({ engine: engine.id, table, source, report, joined }).toEqual({
        engine: engine.id,
        table,
        source,
        report,
        joined: shown.flatMap((bucket, index) =>
          bucket === null
            ? []
            : shown.flatMap((other, o) => (other === bucket ? [[index + 1, o + 1]] : [])),
        ),
      });
    }

    /**
     * Buckets near the ends, of each unit, against core: shown as their first
     * moment, moved by no time and by one unit, compared with themselves
     * moved, filtered on, and clicked, with the times the engine does not
     * convert missing. A bucket that holds the first instant the engine
     * converts but starts before it keeps its first moment in each of those.
     */
    async function bucketsHold(
      engine: Engine,
      table: "edgeat" | "edgewest" | "edgeeast",
      column: string,
      instants: number[],
      source: string,
      report: string,
    ): Promise<void> {
      const converted = (at: number) => converts(engine, at);
      for (const unit of ["hour", "day", "week", "month", "year"] as const) {
        const bucket = call("time-bucket", [col(column)], { unit });
        const rows = await edgeRows(
          engine,
          table,
          {
            ...byId,
            custom: [
              { name: "b", expr: bucket },
              { name: "still", expr: call("time-add", [bucket, lit(0)], { unit: "minute" }) },
              { name: "next", expr: call("time-add", [bucket, lit(1)], { unit }) },
              {
                name: "same",
                expr: call("=", [bucket, call("time-add", [bucket, lit(0)], { unit: "minute" })]),
              },
            ],
            fields: [
              col("id"),
              { type: "custom", name: "b" },
              { type: "custom", name: "still" },
              { type: "custom", name: "next" },
              { type: "custom", name: "same" },
            ],
          },
          source,
          report,
        );
        const want = instants.map((at, index) => {
          if (!converted(at)) return [index + 1, null, null, null, 0];
          const start = startOf(at, unit, report, 1);
          const next = shiftBucket(start, 1, unit, report, 1);
          // An hour on is arithmetic on the instant; a day or more is read on the clock.
          return [index + 1, start, start, unit === "hour" || converted(next) ? next : null, 1];
        });
        const context = { engine: engine.id, table, source, report, unit };
        expect({ ...context, rows }).toEqual({ ...context, rows: want });
        for (const start of new Set(want.flatMap((row) => (row[1] === null ? [] : [row[1]])))) {
          const holding = want.flatMap((row) => (row[1] === start ? [[row[0]]] : []));
          const filtered = await edgeRows(
            engine,
            table,
            { ...byId, filters: [call("=", [bucket, instant(start as number)])] },
            source,
            report,
          );
          const summary: StructuredQuery = {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table },
            stages: [
              {
                breakouts: [{ name: "b", expr: bucket }],
                aggregations: [{ name: "count", expr: call("count", []) }],
              },
            ],
          };
          const behind = drills(
            summary,
            [{ column: "b", from: start as number, to: bucketEnd(start as number, unit, report) }],
            metadataOn(engine.id),
            { timeZone: report },
          ).find((drill) => drill.kind === "underlying")?.query as StructuredQuery;
          const clicked = await edgeRows(
            engine,
            table,
            { ...(behind.stages[0] as Stage), ...byId },
            source,
            report,
          );
          expect({ ...context, bucket: iso(start as number), filtered, clicked }).toEqual({
            ...context,
            bucket: iso(start as number),
            filtered: holding,
            clicked: holding,
          });
        }
      }
    }

    it("filter, drill to, and join on days near each end exactly as they show them, and keep each bucket's first moment, east and west of UTC", async () => {
      for (const engine of engines) {
        const [first, last] = ends(engine);
        const instants = [first, last].flatMap((end) => AROUND.map((step) => end + step));
        await engine.create(
          "edgeat",
          [
            ["id", typesOf(engine).id],
            ["at", instantType(engine)],
          ],
          instants.map((at, index) => [index + 1, iso(at)]),
        );
        for (const report of REPORTS) {
          await daysHold(engine, "edgeat", "at", instants, "UTC", report);
          await bucketsHold(engine, "edgeat", "at", instants, "UTC", report);
        }
        // Wall-clock times of a zone west and one east of UTC, read in the other.
        for (const [table, source, report] of [
          ["edgewest", NY, "Europe/Berlin"],
          ["edgeeast", "Asia/Tokyo", "Pacific/Honolulu"],
        ] as const) {
          await engine.create(
            table,
            [
              ["id", typesOf(engine).id],
              ["wall", typesOf(engine).wall],
            ],
            instants.map((at, index) => [index + 1, formatLocal(at, source).replace("T", " ")]),
          );
          await daysHold(engine, table, "wall", instants, source, report);
          await bucketsHold(engine, table, "wall", instants, source, report);
        }
      }
    }, 900_000);

    it("select by a bucket the rows whose bucket the engine shows as it, for generated times, zones, and units", async () => {
      const seed = 20261207;
      const random = mulberry32(seed);
      for (const engine of engines) {
        const [first, last] = ends(engine);
        // Times anywhere from 1960 to 2050, and within two days of each end.
        const instants = Array.from({ length: 40 }, () =>
          random() < 0.5
            ? Date.parse("1960-01-01T00:00:00Z") + Math.floor(random() * 90 * 365.25 * 86_400_000)
            : pick(random, [first, last]) + Math.floor((random() - 0.5) * 4 * 86_400_000),
        );
        await engine.create(
          "generated",
          [
            ["id", typesOf(engine).id],
            ["at", instantType(engine)],
          ],
          instants.map((at, index) => [index + 1, iso(at)]),
        );
        for (let round = 0; round < 4; round++) {
          const report = pick(random, [...REPORTS, CHATHAM, ST_JOHNS, "UTC"]);
          const unit = pick(random, ["hour", "day", "week", "month", "year"] as const);
          const bucket = call("time-bucket", [col("at")], { unit });
          const stage = (extra: Partial<Stage>): StructuredQuery => ({
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine.id), table: "generated" },
            stages: [{ ...byId, ...extra }],
          });
          const ask = async (query: StructuredQuery) => {
            const metadata = metadataFrom([relation(engine.id, "generated", "at", "wideInstant")]);
            const resolved = resolve(query, metadata);
            expect(resolved.diagnostics).toEqual([]);
            const settings = {
              reportTimeZone: report,
              sourceTimeZone: "UTC",
              weekStart: 1 as const,
            };
            const compiled = compile(resolved, engine.dialect, settings);
            return (await run(engine, compiled.request, compiled.decoding, settings)).map((row) =>
              row.map((value) => (value === null ? null : Number(value))),
            );
          };
          const shown = await ask(
            stage({
              custom: [{ name: "b", expr: bucket }],
              fields: [col("id"), { type: "custom", name: "b" }],
            }),
          );
          const values = [...new Set(shown.map((row) => row[1]).filter((v) => v !== null))];
          for (const value of values.slice(0, 6)) {
            const context = { seed, engine: engine.id, report, unit, value: iso(value as number) };
            const selected = await ask(
              stage({ filters: [call("=", [bucket, instant(value as number)])] }),
            );
            expect({ ...context, selected }).toEqual({
              ...context,
              selected: shown.filter((row) => row[1] === value).map((row) => [row[0]]),
            });
          }
        }
      }
    }, 300_000);
  });

  describe("time buckets a change of the clock splits, or whose first reading it skips (R3)", () => {
    for (const [zone, changes] of Object.entries(SPLITS)) {
      it(`group, filter, and drill to exactly each bucket's rows in ${zone}`, async (context) => {
        {
          const own = engines
            .map((engine) => ownClock(engine, zone))
            .find((why) => why !== undefined);
          if (own !== undefined) {
            context.skip(own);
            return;
          }
          const near = SPLIT_INSTANTS.map((at, index) => ({ at, id: index + 1 })).filter(({ at }) =>
            changes.some((change) => Math.abs(at - change) <= 3 * 3_600_000),
          );
          for (const unit of ["hour", "day", "week", "month"] as const) {
            const bucket = call("time-bucket", [col("at")], { unit });
            const context = { zone, unit };
            const starts = (
              await everywhere(
                "splits",
                {
                  custom: [{ name: "b", expr: bucket }],
                  ...byId,
                  fields: [col("id"), { type: "custom", name: "b" }],
                },
                zone,
                zone,
              )
            ).map((row) => row[1] as number);
            const expected = SPLIT_INSTANTS.map((at) => startOf(at, unit, zone, 1));
            expect({ ...context, starts: starts.map(iso) }).toEqual({
              ...context,
              starts: expected.map(iso),
            });
            for (const start of new Set(near.map(({ at }) => startOf(at, unit, zone, 1)))) {
              const each = { ...context, start: iso(start), span: bucketIsSpan(start, unit, zone) };
              const ids = (holds: (other: number) => boolean) =>
                SPLIT_INSTANTS.flatMap((_, index) =>
                  holds(expected[index] as number) ? [[index + 1]] : [],
                );
              for (const [op, holds] of [
                ["=", (other: number) => other === start],
                [">=", (other: number) => other >= start],
                ["<", (other: number) => other < start],
              ] as const) {
                const filtered = await everywhere(
                  "splits",
                  { ...byId, filters: [call(op, [bucket, instant(start)])] },
                  zone,
                  zone,
                );
                expect({ ...each, op, filtered }).toEqual({ ...each, op, filtered: ids(holds) });
              }
              // A click on the bucket's bar, as the chart reports it, and the rows behind it.
              const summary = (engine: EngineId): StructuredQuery => ({
                type: "structured",
                version: 1,
                datasourceId: DATASOURCE,
                source: { type: "table", schema: schemaOf(engine), table: "splits" },
                stages: [
                  {
                    breakouts: [{ name: "b", expr: bucket }],
                    aggregations: [{ name: "count", expr: call("count", []) }],
                  },
                ],
              });
              const behind = (engine: EngineId): StructuredQuery => {
                const found = drills(
                  summary(engine),
                  [{ column: "b", from: start, to: bucketEnd(start, unit, zone) }],
                  metadataOn(engine),
                  { timeZone: zone },
                ).find((drill) => drill.kind === "underlying")?.query as StructuredQuery;
                const [stage] = found.stages;
                return { ...found, stages: [{ ...stage, ...byId }] };
              };
              const clicked = await everywhere("splits", behind, zone, zone);
              expect({ ...each, clicked }).toEqual({
                ...each,
                clicked: ids((other) => other === start),
              });
            }
          }
        }
      }, 300_000);
    }
  });

  describe("relative periods at a change of the clock", () => {
    type Options = {
      direction: "current" | "last" | "next";
      amount: number;
      unit: "hour" | "day";
      includeCurrent: boolean;
    };

    /** The period's rows on every engine, against the rows whose bucket core counts in it. */
    async function holds(zone: string, now: number, options: Options): Promise<void> {
      const asked = (engine: EngineId): StructuredQuery =>
        resolveRelativeTimes(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: schemaOf(engine), table: "splits" },
            stages: [{ ...byId, filters: [call("time-relative", [col("at")], options)] }],
          },
          now,
          zone,
          1,
        );
      const { from, to } = resolveDateRange({ type: "relative", ...options }, now, zone, 1);
      const context = { zone, now: iso(now), ...options };
      const rows = await everywhere("splits", asked, zone, zone);
      const ids = SPLIT_INSTANTS.flatMap((at, index) => {
        const start = startOf(at, options.unit, zone, 1);
        return (from === null || start >= from) && (to === null || start < to) ? [[index + 1]] : [];
      });
      expect({ ...context, rows }).toEqual({ ...context, rows: ids });
    }

    /** Periods around a zone's own changes that reach back across one, and what they hold. */
    const AROUND: Record<string, [number, Options]> = {
      // Chatham's current hour as its clock goes back from 03:45 to 02:45, which
      // was two clock hours; St John's last seven days after its clock went
      // back from 00:01 to 23:01, which left out a row of 31 October.
      [CHATHAM]: [
        Date.parse("2026-04-04T13:30:00Z"),
        { direction: "current", amount: 1, unit: "hour", includeCurrent: true },
      ],
      [ST_JOHNS]: [
        Date.parse("2009-11-01T03:40:00Z"),
        { direction: "last", amount: 7, unit: "day", includeCurrent: false },
      ],
    };

    for (const [zone, changes] of Object.entries(SPLITS)) {
      it(`select exactly the rows their buckets count, current, last, and next, with and without the current one, in ${zone}`, async (context) => {
        const own = engines
          .map((engine) => ownClock(engine, zone))
          .find((why) => why !== undefined);
        if (own !== undefined) {
          context.skip(own);
          return;
        }
        for (const change of changes) {
          for (const now of [change - 30 * 60_000, change + 10 * 60_000, change + 30 * 60_000]) {
            for (const unit of ["hour", "day"] as const) {
              for (const [direction, includeCurrent] of [
                ["current", true],
                ["last", false],
                ["last", true],
                ["next", false],
                ["next", true],
              ] as const) {
                await holds(zone, now, { direction, amount: 1, unit, includeCurrent });
              }
            }
          }
        }
        const around = AROUND[zone];
        if (around !== undefined) await holds(zone, around[0], around[1]);
      }, 300_000);
    }
  });

  describe("a bucket whose first reading the clock skips (R3)", () => {
    const HOUR = 3_600_000;
    const units = ["hour", "day", "week", "month", "quarter", "year"] as const;
    const at = col("at");

    for (const [index, skip] of SKIPS.entries()) {
      const { zone, change } = skip;
      it(`is its first moment shown, compared, moved, taken apart, joined on, and in a later step, in ${zone}`, async (context) => {
        const why = engines
          .map((engine) => skipped(engine, skip))
          .find((reason) => reason !== undefined);
        if (why !== undefined) {
          context.skip(why);
          return;
        }
        {
          const ids = [1, 2, 3].map((n) => index * 3 + n);
          const mine = call("in", [col("id"), ...ids.map((id) => lit(id))]);
          const instants = ids.map((id) => SKIP_INSTANTS[id - 1] as number);
          for (const unit of units) {
            const context = { zone, change: iso(change), unit };
            const b = call("time-bucket", [at], { unit });
            const named = (name: string, expr: Expr) => ({ name, expr });
            const custom = [
              named("b", b),
              named("same", call("time-add", [b, lit(0)], { unit: "minute" })),
              named("hour_later", call("time-add", [b, lit(1)], { unit: "hour" })),
              named("day_later", call("time-add", [b, lit(1)], { unit: "day" })),
              named("hour", call("time-part", [b], { part: "hour-of-day" })),
              named("minute", call("time-part", [b], { part: "minute-of-hour" })),
              named("day", call("time-part", [b], { part: "day-of-month" })),
              named("at_it", call("=", [b, at])),
              named("before_it", call("<", [b, at])),
            ];
            const used = await everywhere(
              "skips",
              {
                custom,
                filters: [mine],
                fields: [
                  col("id"),
                  ...custom.map(({ name }) => ({ type: "custom" as const, name })),
                ],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
              zone,
              zone,
            );
            const starts = instants.map((when) => startOf(when, unit, zone, 1));
            expect({ ...context, used }).toEqual({
              ...context,
              used: ids.map((id, n) => {
                const start = starts[n] as number;
                const parts = zonedParts(start, zone);
                return [
                  id,
                  start,
                  start,
                  start + HOUR,
                  addUnits(start, 1, "day", zone),
                  parts.hour,
                  parts.minute,
                  parts.day,
                  start === instants[n] ? 1 : 0,
                  start < (instants[n] as number) ? 1 : 0,
                ];
              }),
            });
            // Each row joined to the rows at its bucket's first moment.
            const joined = await everywhere(
              "skips",
              (engine) => ({
                type: "structured",
                version: 1,
                datasourceId: DATASOURCE,
                source: { type: "table", schema: schemaOf(engine), table: "skips" },
                stages: [
                  {
                    joins: [
                      {
                        alias: "o",
                        source: { type: "table", schema: schemaOf(engine), table: "skips" },
                        strategy: "inner",
                        on: call("=", [b, { type: "column", name: "at", join: "o" }]),
                      },
                    ],
                    filters: [mine],
                    fields: [col("id"), { type: "column", name: "id", join: "o" }],
                    orderBy: [
                      { by: col("id"), direction: "asc" },
                      { by: { type: "column", name: "id", join: "o" }, direction: "asc" },
                    ],
                  },
                ],
              }),
              zone,
              zone,
            );
            expect({ ...context, joined }).toEqual({
              ...context,
              joined: ids.flatMap((id, n) =>
                SKIP_INSTANTS.flatMap((other, o) => (other === starts[n] ? [[id, o + 1]] : [])),
              ),
            });
            // Grouped in one step, and read in the next.
            const later = await everywhere(
              "skips",
              (engine) => ({
                type: "structured",
                version: 1,
                datasourceId: DATASOURCE,
                source: { type: "table", schema: schemaOf(engine), table: "skips" },
                stages: [
                  {
                    filters: [mine],
                    breakouts: [{ name: "b", expr: b }],
                    aggregations: [{ name: "count", expr: call("count", []) }],
                  },
                  {
                    custom: [
                      named("same", call("time-add", [col("b"), lit(0)], { unit: "minute" })),
                      named("minute", call("time-part", [col("b")], { part: "minute-of-hour" })),
                    ],
                    fields: [
                      col("b"),
                      col("count"),
                      { type: "custom", name: "same" },
                      { type: "custom", name: "minute" },
                    ],
                    orderBy: [{ by: col("b"), direction: "asc" }],
                  },
                ],
              }),
              zone,
              zone,
            );
            const counts = new Map<number, number>();
            for (const start of starts) counts.set(start, (counts.get(start) ?? 0) + 1);
            expect({ ...context, later }).toEqual({
              ...context,
              later: [...counts]
                .sort(([a], [b]) => a - b)
                .map(([start, count]) => [start, count, start, zonedParts(start, zone).minute]),
            });
          }
        }
      }, 300_000);
    }
  });
});
