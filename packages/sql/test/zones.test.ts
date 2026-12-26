import type { Expr, TimeUnit } from "@novi/core";
import {
  addUnits,
  bucketEnd,
  bucketIsSpan,
  call,
  col,
  lit,
  parseTime,
  startOf,
  zonedParts,
} from "@novi/core";
import { beforeAll, describe, expect } from "vitest";
import { forEachEngine } from "./engines.ts";
import type { EngineId } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";
import {
  byId,
  createTimes,
  everywhereOn,
  instant,
  iso,
  MOMENTS,
  NY,
  READINGS,
  refusedOn,
  type Table,
  typesOf,
  UNITS,
  unchanged,
  WALLS,
  ZONES,
} from "./zone-tables.ts";

/**
 * Wall-clock readings and time arithmetic in zones whose changes are not an
 * hour: Troll's two hours, Lord Howe's half hour, and Apia's move across the
 * date line, which skipped December 30th 2011. `packages/core/src/time.ts`
 * is the oracle: a reading means what `parseTime` reads it as (R2), and a
 * time moved by units lands where `addUnits` moves it.
 */

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      await createTimes(engine, "walls", "wall", typesOf(engine).wall, READINGS);
      await createTimes(engine, "moments", "at", typesOf(engine).at, MOMENTS.map(iso));
    }
  });

  const everywhere = (
    table: Table,
    stage: Parameters<typeof everywhereOn>[2],
    zone: string,
    report?: string,
  ) => everywhereOn(engines, table, stage, zone, report);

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
          // The other comparisons are these with the constant a millisecond on (`clock.test.ts`).
          for (const op of ["<", "=", ">"] as const) {
            const holds = (at: number) =>
              op === "<" ? at < constant : op === "=" ? at === constant : at > constant;
            const expected = instants.flatMap((at, index) => (holds(at) ? [[index + 1]] : []));
            const context = { zone, op, constant: iso(constant) };
            const stored = await everywhere(
              "walls",
              { ...byId, filters: [call(op, [col("wall"), instant(constant)])] },
              zone,
            );
            expect({ ...context, stored }).toEqual({ ...context, stored: expected });
            if (op !== "<") continue;
            const computed = await everywhere(
              "walls",
              { ...byId, filters: [call(op, [unchanged(col("wall")), instant(constant)])] },
              zone,
            );
            expect({ ...context, computed }).toEqual({ ...context, computed: expected });
          }
        }
      }
    });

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
        // A span of the instant, a move of the day, and one of the month: each unit is one of
        // these, and `clock.test.ts` moves by each.
        for (const unit of ["hour", "day", "month"] as const) {
          for (const amount of [1, -1])
            chains.push({ name: `c${chains.length}`, steps: [[amount, unit]] });
        }
        for (let index = 0; index < 4; index++) {
          const steps: [number, TimeUnit][] = [];
          const length = between(random, 2, 4);
          for (let step = 0; step < length; step++) {
            steps.push([between(random, -3, 3), pick(random, UNITS)]);
          }
          chains.push({ name: `c${chains.length}`, steps });
        }
        // A long chain: each move a step of its own, computed once.
        const long: [number, TimeUnit][] = [];
        for (let step = 0; step < 10; step++) {
          long.push([between(random, -3, 3), pick(random, UNITS)]);
        }
        chains.push({ name: `c${chains.length}`, steps: long });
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
            if (refused.length === 0) {
              // A stand-in that merges the moves takes seconds to plan each such chain;
              // `limits.test.ts` has one answer the longest its dialect writes.
              if (
                chain.steps.length > 1 &&
                engine.standIn !== undefined &&
                engine.dialect.mergesSubqueries === true
              )
                refusing.add(engine.id);
              continue;
            }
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
    });
  });

  describe("time buckets in zones whose changes are not an hour", () => {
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
          for (let pickIndex = 0; pickIndex < Math.min(2, distinct.length); pickIndex++) {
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
    });
  });
});
