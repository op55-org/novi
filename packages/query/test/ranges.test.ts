import type { Expr, StructuredQuery } from "@novi/core";
import { call, clockStart, col, isDateOnly, lit, parseTime } from "@novi/core";
import { describe, expect, it } from "vitest";
import { drills, narrowedFilters } from "../src/index.ts";
import { metadata, ordersQuery } from "./fixtures.ts";

/**
 * A drill that narrows a column the question already filters says so once:
 * where one range holds the other, the narrower alone stays, and the rows
 * selected are the rows both ranges select together. Ranges neither of
 * which holds the other both stay.
 */

const MARCH = Date.parse("2026-03-01T00:00:00Z");
const APRIL = Date.parse("2026-04-01T00:00:00Z");

const range = (from: string | null, to: string | null): Expr =>
  call("time-range", [
    col("created_at"),
    from === null ? lit(null) : lit(from, isDateOnly(from) ? "date" : "datetime"),
    to === null ? lit(null) : lit(to, isDateOnly(to) ? "date" : "datetime"),
  ]);

/** Orders by month, filtered by `filters`. */
const byMonth = (filters: Expr[]): StructuredQuery =>
  ordersQuery({
    filters,
    breakouts: [
      {
        name: "created_at_month",
        expr: call("time-bucket", [col("created_at")], { unit: "month" }),
      },
    ],
    aggregations: [{ name: "count", expr: call("count", []) }],
  });

/** The time ranges on Created at of a drill's last stage. */
const rangesOf = (query: StructuredQuery | undefined) =>
  (query?.stages.at(-1)?.filters ?? []).filter(
    (filter) => filter.type === "call" && filter.fn === "time-range",
  );

const clickMarch = (query: StructuredQuery, timeZone?: string) =>
  drills(query, [{ column: "created_at_month", from: MARCH, to: APRIL }], metadata, { timeZone });

const drillRange = call("time-range", [
  col("created_at"),
  lit(new Date(MARCH).toISOString(), "datetime"),
  lit(new Date(APRIL).toISOString(), "datetime"),
]);

describe("a drill on a column the question already filters", () => {
  it("keeps the click's month alone where the question's range holds it, in every drill", () => {
    const quarter = range("2026-01-01", "2026-07-01");
    const offered = clickMarch(byMonth([quarter]));
    const underlying = offered.find((drill) => drill.kind === "underlying");
    expect(rangesOf(underlying?.query)).toEqual([drillRange]);
    const zoom = offered.find((drill) => drill.kind === "zoom");
    expect(rangesOf(zoom?.query)).toEqual([drillRange]);
    const split = offered.find((drill) => drill.kind === "breakout");
    for (const option of split?.options ?? []) expect(rangesOf(option.query)).toEqual([drillRange]);
  });

  it("keeps the question's own words where both hold the same instants", () => {
    const march = range("2026-03-01", "2026-04-01");
    const underlying = clickMarch(byMonth([march])).find((drill) => drill.kind === "underlying");
    expect(rangesOf(underlying?.query)).toEqual([march]);
  });

  it("reads a day in the report's zone", () => {
    const march = range("2026-03-01", "2026-04-01");
    const zone = "America/New_York";
    const from = clockStart({ year: 2026, month: 3, day: 1 }, zone);
    const to = clockStart({ year: 2026, month: 4, day: 1 }, zone);
    const underlying = drills(
      byMonth([march]),
      [{ column: "created_at_month", from, to }],
      metadata,
      { timeZone: zone },
    ).find((drill) => drill.kind === "underlying");
    expect(rangesOf(underlying?.query)).toEqual([march]);
    // In UTC, New York's March is not inside the question's March: both stay.
    const utc = drills(byMonth([march]), [{ column: "created_at_month", from, to }], metadata, {
      timeZone: "UTC",
    }).find((drill) => drill.kind === "underlying");
    expect(rangesOf(utc?.query)).toHaveLength(2);
  });

  it("keeps the question's range where it is the narrower", () => {
    const midMarch = range("2026-03-10", "2026-03-20");
    const underlying = clickMarch(byMonth([midMarch])).find((drill) => drill.kind === "underlying");
    expect(rangesOf(underlying?.query)).toEqual([midMarch]);
  });

  it("keeps both where neither holds the other", () => {
    const overlapping = range("2026-03-15", "2026-05-01");
    const underlying = clickMarch(byMonth([overlapping])).find(
      (drill) => drill.kind === "underlying",
    );
    expect(rangesOf(underlying?.query)).toEqual([overlapping, drillRange]);
  });

  it("keeps a range on another column", () => {
    const quarter = range("2026-01-01", "2026-07-01");
    const added = call("time-range", [
      col("created_at", { via: ["product_id"] }),
      lit(new Date(MARCH).toISOString(), "datetime"),
      lit(new Date(APRIL).toISOString(), "datetime"),
    ]);
    expect(narrowedFilters([quarter], [added], "UTC")).toEqual([quarter, added]);
  });

  it("never drops a relative period, which is not fixed", () => {
    const relative = call("time-relative", [col("created_at")], {
      direction: "last",
      amount: 12,
      unit: "month",
      includeCurrent: false,
    });
    const underlying = clickMarch(byMonth([relative])).find((drill) => drill.kind === "underlying");
    expect(underlying?.query?.stages.at(-1)?.filters).toEqual([relative, drillRange]);
  });
});

/** A seeded source of randomness (mulberry32), so a case can be replayed. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ZONES = ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Chatham", "Europe/London"];
const DAY = 86_400_000;
const START = Date.parse("2026-02-20T00:00:00Z");

/** The ends of a `time-range` as instants, as the function reads them: a day is its first moment. */
function endsOf(filter: Expr, timeZone: string): [number | null, number | null] {
  if (filter.type !== "call") throw new Error("Not a range.");
  const end = (expr: Expr | undefined) => {
    if (expr?.type !== "literal" || expr.value === null) return null;
    const text = String(expr.value);
    if (isDateOnly(text)) {
      const [year, month, day] = text.split("-").map(Number) as [number, number, number];
      return clockStart({ year, month, day }, timeZone);
    }
    const instant = parseTime(text, timeZone);
    if (instant === null) throw new Error(`No instant: ${text}`);
    return instant;
  };
  return [end(filter.args[1]), end(filter.args[2])];
}

/** Whether `at` is in a `time-range`. */
function inRange(filter: Expr, at: number, timeZone: string): boolean {
  const [from, to] = endsOf(filter, timeZone);
  return (from === null || at >= from) && (to === null || at < to);
}

/** Whether every instant of `inner` is in `outer`. */
function holdsAll(outer: Expr, inner: Expr, timeZone: string): boolean {
  const [a, b] = endsOf(outer, timeZone);
  const [c, d] = endsOf(inner, timeZone);
  return (a === null || (c !== null && c >= a)) && (b === null || (d !== null && d <= b));
}

describe("narrowing generated ranges", () => {
  it("selects the rows both ranges select, keeping one only where one holds the other", () => {
    for (let seed = 1; seed <= 600; seed++) {
      const next = random(seed);
      const zone = ZONES[Math.floor(next() * ZONES.length)] ?? "UTC";
      const pick = () => {
        const roll = next();
        if (roll < 0.12) return null;
        const at = START + Math.floor(next() * 60) * DAY + (next() < 0.5 ? 0 : 6 * 3_600_000);
        // A day, or an instant: the two forms a range's ends take.
        return roll < 0.55 ? new Date(at).toISOString().slice(0, 10) : new Date(at).toISOString();
      };
      const ends = () => {
        const a = pick();
        const b = pick();
        return [a, b] as const;
      };
      const [qa, qb] = ends();
      const [da, db] = ends();
      const question = range(qa, qb);
      const added = range(da, db);
      const result = narrowedFilters([question], [added], zone);
      for (let row = 0; row < 120; row++) {
        const at = START - 5 * DAY + Math.floor(next() * 75 * DAY);
        const both = inRange(question, at, zone) && inRange(added, at, zone);
        const narrowed = result.every((filter) => inRange(filter, at, zone));
        if (both !== narrowed) {
          throw new Error(
            `Seed ${seed} in ${zone}: ${JSON.stringify([qa, qb])} and ${JSON.stringify([da, db])} at ${new Date(at).toISOString()}`,
          );
        }
      }
      const one = holdsAll(question, added, zone) || holdsAll(added, question, zone);
      expect(result).toHaveLength(one ? 1 : 2);
    }
  });
});
