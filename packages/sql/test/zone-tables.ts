import type { ColumnInfo, Expr, RelationInfo, StructuredQuery, TimeUnit } from "@novi/core";
import { call, col, lit, metadataFrom, parseTime } from "@novi/core";
import { resolve } from "@novi/query";
import { expect } from "vitest";
import { compile, tryCompile } from "../src/index.ts";
import { copiesMoves, type Engine, expectAgreed, run, type Value } from "./engines.ts";
import {
  DATASOURCE,
  describedColumn,
  descriptorOf,
  type EngineId,
  relations,
  schemaOf,
} from "./fixtures.ts";

/**
 * The tables, readings, and questions of the tests of zones whose changes are
 * not an hour (`zones.test.ts`, `zones-ends.test.ts`, `zones-changes.test.ts`).
 */

export const NY = "America/New_York";
export const TROLL = "Antarctica/Troll";
export const LORD_HOWE = "Australia/Lord_Howe";
export const APIA = "Pacific/Apia";

/** Readings around each zone's changes; every zone reads every row. */
export const WALLS: Record<string, string[]> = {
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
export const ZONES = Object.keys(WALLS);
export const READINGS = Object.values(WALLS).flat();
export const UNITS: TimeUnit[] = ["minute", "hour", "day", "week", "month", "quarter", "year"];

/** Instants near each zone's changes: the instants of its readings, and a minute either side. */
export const MOMENTS = [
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
export const CHATHAM = "Pacific/Chatham";
export const ST_JOHNS = "America/St_Johns";
export const SPLITS: Record<string, number[]> = {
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
export const ownClock = (engine: Engine, zone: string): string | undefined => {
  const own = engine.descriptor.differences.ownClock;
  return own?.zones.includes(zone) === true ? own.why : undefined;
};

/** Whether the engine's server converts an instant in a named zone (`Differences.zoneRange`). */
export const converts = (engine: Engine, at: number): boolean => {
  const range = engine.descriptor.differences.zoneRange?.range;
  return range === undefined || (at >= range[0] && at <= range[1]);
};

export const SPLIT_INSTANTS = [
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
export const SKIPS: { zone: string; change: number; units: TimeUnit[] }[] = [
  { zone: CHATHAM, change: Date.parse("2026-09-26T14:00:00Z"), units: ["hour"] },
  // A minute past midnight, like St John's of 2009: its day begins as it was, by the clock.
  {
    zone: "America/Goose_Bay",
    change: Date.parse("1988-04-03T04:01:00Z"),
    units: ["hour", "day"],
  },
  // Before 1970, and across midnight.
  {
    zone: "America/Toronto",
    change: Date.parse("1919-03-31T04:30:00Z"),
    units: ["day", "week"],
  },
  {
    zone: "Asia/Kathmandu",
    change: Date.parse("1985-12-31T18:30:00Z"),
    units: ["day", "month", "year"],
  },
];

/**
 * Why an engine cannot hold a change of `SKIPS` and its readings, where it
 * cannot: it reads the zone by its own clock, or does not convert the
 * instant in a named zone.
 */
export const skipped = (
  engine: Engine,
  { zone, change }: (typeof SKIPS)[number],
): string | undefined =>
  ownClock(engine, zone) ??
  (converts(engine, change) ? undefined : engine.descriptor.differences.zoneRange?.why);
/** The change itself, and ten minutes either side of it. */
export const SKIP_INSTANTS = SKIPS.flatMap(({ change }) =>
  [-10, 0, 10].map((minutes) => change + minutes * 60_000),
);

export const iso = (epoch: number) => new Date(epoch).toISOString();
export const instant = (epoch: number) => lit(iso(epoch), "datetime");

/** The engine's types of an identifier, an instant, and a wall-clock reading. */
export const typesOf = (engine: Engine) => ({
  id: engine.descriptor.types.integer,
  at: engine.descriptor.types.instant,
  wall: engine.descriptor.types.local,
});

/**
 * A table of an id and one time, `column`, as the engine reports it: the
 * time of the engine's type `kind`, the one the table was made with.
 */
export function relation(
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
  ): ColumnInfo => describedColumn(name, baseType, databaseType, storage);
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

/** A table of an id and one time, as `values` are written for `engine`; its rows are numbered from 1. */
export const createTimes = (
  engine: Engine,
  table: string,
  column: "at" | "wall",
  type: string,
  values: readonly (string | null)[],
) =>
  engine.create(
    table,
    [
      ["id", typesOf(engine).id],
      [column, type],
    ],
    values.map((value, index) => [index + 1, value]),
  );

export type Table =
  | "walls"
  | "moments"
  | "splits"
  | "skips"
  | "edges"
  | "edgeat"
  | "edgewest"
  | "edgeeast";

export const metadataOn = (engine: EngineId) =>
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
export async function rowsOn(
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
  if (copiesMoves(engine.dialect) && only !== undefined && later.length === 0) {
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
export function refusedOn(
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
export async function everywhereOn(
  engines: readonly Engine[],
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

export const byId = {
  fields: [col("id")],
  orderBy: [{ by: col("id"), direction: "asc" as const }],
};

export const unchanged = (expr: Expr) => call("time-add", [expr, lit(0)], { unit: "minute" });
