import {
  call,
  col,
  type Expr,
  lit,
  shiftBucket,
  startOf,
  TIME_UNITS,
  type TimeUnit,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import { resolveRelativeTimesIn } from "../src/index.ts";

/**
 * Relative periods resolve to instants on their unit's boundaries, so two
 * people asking a moment apart get the same statement (and share a cached
 * result) until the unit turns; what a person gave exactly stays exact.
 */

const DIRECTIONS = ["last", "next", "current"] as const;
const ZONES = ["UTC", "America/New_York", "Australia/Lord_Howe", "Asia/Kolkata"];

const relative = (
  direction: (typeof DIRECTIONS)[number],
  unit: TimeUnit,
  amount: number,
  includeCurrent: boolean,
): Expr => call("time-relative", [col("created_at")], { direction, amount, unit, includeCurrent });

describe("relative periods", () => {
  for (const zone of ZONES) {
    for (const unit of TIME_UNITS) {
      it(`in ${zone}, by ${unit}, are the same for every moment of the ${unit}, and move when it turns`, () => {
        // A moment within a day of New York's spring change, where a bucket can be short.
        const moment = Date.parse("2026-03-08T07:30:00Z");
        const start = startOf(moment, unit, zone, 1);
        const end = shiftBucket(start, 1, unit, zone, 1);
        const first = start;
        const last = end - 1;
        for (const direction of DIRECTIONS) {
          for (const includeCurrent of [false, true]) {
            for (const amount of [1, 3, 30]) {
              const expr = relative(direction, unit, amount, includeCurrent);
              const atFirst = resolveRelativeTimesIn(expr, first, zone, 1);
              const atLast = resolveRelativeTimesIn(expr, last, zone, 1);
              expect(atLast, `${direction} ${amount} ${unit} ${includeCurrent}`).toEqual(atFirst);
              const next = resolveRelativeTimesIn(expr, end, zone, 1);
              expect(next).not.toEqual(atFirst);
            }
          }
        }
      });
    }
  }

  it("keep ends a person gave exactly, to the millisecond", () => {
    const exact = "2026-03-02T09:15:30.250Z";
    const range = call("time-range", [col("created_at"), lit(exact, "datetime"), lit(null)]);
    const resolved = resolveRelativeTimesIn(range, Date.now(), "UTC", 1);
    expect(resolved).toEqual(
      call("time-range", [col("created_at"), lit(exact, "datetime"), lit(null)]),
    );
  });

  it("keep now() the instant it is asked at: a person who writes it asks for that moment", () => {
    const now = Date.parse("2026-03-02T09:15:30.250Z");
    expect(resolveRelativeTimesIn(call("now", []), now, "UTC", 1)).toEqual(
      lit("2026-03-02T09:15:30.250Z", "datetime"),
    );
  });
});
