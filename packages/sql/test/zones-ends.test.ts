import type { Stage, StructuredQuery } from "@novi/core";
import {
  bucketEnd,
  call,
  col,
  formatDay,
  formatLocal,
  lit,
  metadataFrom,
  parseTime,
  shiftBucket,
  startOf,
} from "@novi/core";
import { drills, resolve } from "@novi/query";
import { describe, expect } from "vitest";
import { compile } from "../src/index.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";
import { mulberry32, pick } from "./random.ts";
import {
  byId,
  CHATHAM,
  converts,
  createTimes,
  everywhereOn,
  instant,
  iso,
  metadataOn,
  NY,
  relation,
  rowsOn,
  ST_JOHNS,
  type Table,
  typesOf,
} from "./zone-tables.ts";

/**
 * Times outside the range of instants a server converts in a named zone, and
 * times near its ends (`Differences.zoneRange`): missing, or as core has them
 * (`packages/core/src/time.ts`), never by UTC's clock.
 */

forEachEngine(({ engines, it }) => {
  const _everywhere = (
    table: Table,
    stage: Parameters<typeof everywhereOn>[2],
    zone: string,
    report?: string,
  ) => everywhereOn(engines, table, stage, zone, report);

  describe("times outside the range a server converts", () => {
    /** UTC readings far from today, each early on a day, so New York's day is the one before. */
    const FAR = ["1960-06-15 02:00:00", "2000-06-15 02:00:00", "2050-06-15 02:00:00"];
    it("read in a named zone as missing, never by UTC's clock", async () => {
      for (const engine of engines) {
        await createTimes(engine, "far", "wall", typesOf(engine).wall, FAR);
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
    const REPORTS = ["Europe/Berlin", NY];
    /** Times a day, an hour, and a moment from an end, either side. */
    const NEAR = [-24 * HOUR, -HOUR, 0, 1000, HOUR, 24 * HOUR];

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
     * Days are held by `daysHold`; a quarter and a year begin as a month does.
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
      for (const unit of ["hour", "week", "month"] as const) {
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
        const instants = [first, last].flatMap((end) => NEAR.map((step) => end + step));
        await createTimes(engine, "edgeat", "at", instantType(engine), instants.map(iso));
        // An engine that converts every instant has no end to go wrong at: one report's zone,
        // and the readings furthest from it, say that these are times as any other.
        const bounded = engine.descriptor.differences.zoneRange !== undefined;
        for (const report of bounded ? REPORTS : REPORTS.slice(1)) {
          await daysHold(engine, "edgeat", "at", instants, "UTC", report);
          await bucketsHold(engine, "edgeat", "at", instants, "UTC", report);
        }
        // Wall-clock times of a zone west and one east of UTC, read in the other.
        for (const [table, source, report] of [
          ["edgeeast", "Asia/Tokyo", "Pacific/Honolulu"],
          ["edgewest", NY, "Europe/Berlin"],
        ].slice(0, bounded ? 2 : 1) as ["edgeeast" | "edgewest", string, string][]) {
          await createTimes(
            engine,
            table,
            "wall",
            typesOf(engine).wall,
            instants.map((at) => formatLocal(at, source).replace("T", " ")),
          );
          await daysHold(engine, table, "wall", instants, source, report);
          await bucketsHold(engine, table, "wall", instants, source, report);
        }
      }
    });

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
        await createTimes(engine, "generated", "at", instantType(engine), instants.map(iso));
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
    });
  });
});
