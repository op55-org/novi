import type { Expr, StructuredQuery } from "@novi/core";
import {
  addUnits,
  bucketEnd,
  bucketIsSpan,
  call,
  col,
  lit,
  resolveDateRange,
  startOf,
  zonedParts,
} from "@novi/core";
import { drills, resolveRelativeTimes } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { forEachEngine } from "./engines.ts";
import { DATASOURCE, type EngineId, schemaOf } from "./fixtures.ts";
import {
  byId,
  CHATHAM,
  createTimes,
  everywhereOn,
  instant,
  iso,
  metadataOn,
  ownClock,
  SKIP_INSTANTS,
  SKIPS,
  SPLIT_INSTANTS,
  SPLITS,
  ST_JOHNS,
  skipped,
  type Table,
  typesOf,
} from "./zone-tables.ts";

/**
 * Buckets a change of the clock splits, or whose first reading it skips
 * (R3), and relative periods beside such changes, against core
 * (`packages/core/src/time.ts`).
 */

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      await createTimes(engine, "splits", "at", typesOf(engine).at, SPLIT_INSTANTS.map(iso));
      await createTimes(
        engine,
        "skips",
        "at",
        typesOf(engine).at,
        // Missing where the engine cannot hold the change (`skipped`).
        SKIP_INSTANTS.map((at, index) => {
          const skip = SKIPS[Math.floor(index / 3)];
          return skip === undefined || skipped(engine, skip) ? null : iso(at);
        }),
      );
    }
  });

  const everywhere = (
    table: Table,
    stage: Parameters<typeof everywhereOn>[2],
    zone: string,
    report?: string,
  ) => everywhereOn(engines, table, stage, zone, report);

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
      });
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
          for (const now of [change - 30 * 60_000, change + 10 * 60_000]) {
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
      });
    }
  });

  describe("a bucket whose first reading the clock skips (R3)", () => {
    const HOUR = 3_600_000;
    const at = col("at");

    for (const [index, skip] of SKIPS.entries()) {
      const { zone, change, units } = skip;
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
          for (const [nth, unit] of units.entries()) {
            const context = { zone, change: iso(change), unit };
            // A day on by the clock takes InfluxDB seconds to plan, and starts from the first
            // moment alone: once a zone, and not of Goose Bay's hour, skipped as Chatham's is.
            const dayOn = nth === 0 && zone !== "America/Goose_Bay";
            const b = call("time-bucket", [at], { unit });
            const named = (name: string, expr: Expr) => ({ name, expr });
            const custom = [
              named("b", b),
              named("same", call("time-add", [b, lit(0)], { unit: "minute" })),
              named("hour_later", call("time-add", [b, lit(1)], { unit: "hour" })),
              ...(dayOn
                ? [named("day_later", call("time-add", [b, lit(1)], { unit: "day" }))]
                : []),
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
                  ...(dayOn ? [addUnits(start, 1, "day", zone)] : []),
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
      });
    }
  });
});
