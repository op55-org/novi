import { describe, expect, it } from "vitest";
import {
  addUnits,
  bucketEnd,
  clockChangesNear,
  clockStart,
  formatDay,
  formatLocal,
  parseTime,
  readableCalendar,
  readsTwice,
  resolveDateRange,
  shiftBucket,
  skippedLabelDistances,
  startOf,
  zonedParts,
  zonedToEpoch,
  zoneOffset,
} from "../src/index.ts";

const NY = "America/New_York";
const KOLKATA = "Asia/Kolkata";
const utc = (text: string) => Date.parse(text);

describe("readsTwice", () => {
  it("holds for exactly the instants whose reading another instant has too", () => {
    const zones = [
      [NY, "2026-11-01T06:00:00Z"],
      [NY, "2026-03-08T07:00:00Z"],
      ["Australia/Lord_Howe", "2026-04-04T15:00:00Z"],
      ["Pacific/Chatham", "2026-04-04T14:00:00Z"],
      ["Antarctica/Troll", "2026-10-25T01:00:00Z"],
      // Its clock went back a day, less an hour.
      ["Pacific/Kwajalein", "1969-09-30T13:00:00Z"],
    ] as const;
    const step = 15 * 60_000;
    for (const [zone, change] of zones) {
      const around = Array.from({ length: 8 * 24 * 4 }, (_, i) => utc(change) + (i - 384) * step);
      const readings = new Map<string, number>();
      const reading = (at: number) => formatLocal(at, zone);
      for (const at of around) readings.set(reading(at), (readings.get(reading(at)) ?? 0) + 1);
      // Away from the edges of what was read, whose twins may lie outside it.
      for (const at of around.slice(100, -100)) {
        const twice = (readings.get(reading(at)) ?? 0) > 1;
        expect([zone, new Date(at).toISOString(), readsTwice(at, zone)]).toEqual([
          zone,
          new Date(at).toISOString(),
          twice,
        ]);
      }
    }
    expect(readsTwice(utc("2026-11-01T05:30:00Z"), "UTC")).toBe(false);
  });
});

it.each(["UTC", NY, KOLKATA])("bounds the wall readings the collector can read in %s", (zone) => {
  const [first, last] = readableCalendar(zone);
  const read = (wall: number) => zonedToEpoch(zonedParts(wall, "UTC"), zone);
  for (const wall of [first, last]) expect(Math.abs(read(wall))).toBeLessThanOrEqual(8.64e15);
  for (const wall of [first - 1, last + 1]) expect(Math.abs(read(wall)) <= 8.64e15).toBe(false);
});

describe("zonedParts and zonedToEpoch", () => {
  it("reads a zone's wall clock", () => {
    expect(zonedParts(utc("2026-01-15T12:00:00Z"), NY)).toMatchObject({
      year: 2026,
      month: 1,
      day: 15,
      hour: 7,
      minute: 0,
      weekday: 4,
    });
    expect(zonedParts(utc("2026-01-15T20:45:10.250Z"), KOLKATA)).toMatchObject({
      year: 2026,
      month: 1,
      day: 16,
      hour: 2,
      minute: 15,
      second: 10,
      millisecond: 250,
      weekday: 5,
    });
    expect(zoneOffset(utc("2026-07-01T00:00:00Z"), NY)).toBe(-4 * 3_600_000);
    expect(zoneOffset(utc("2026-07-01T00:00:00Z"), "UTC")).toBe(0);
  });

  it("round-trips ordinary readings", () => {
    for (const zone of ["UTC", NY, KOLKATA, "Europe/Podgorica", "Pacific/Auckland"]) {
      for (const instant of [utc("2026-01-01T00:00:00Z"), utc("2026-06-30T23:59:59.999Z"), 0]) {
        expect(zonedToEpoch(zonedParts(instant, zone), zone)).toBe(instant);
      }
    }
  });

  it("handles readings around clock changes", () => {
    // New York, 2026-03-08: 02:00 becomes 03:00.
    expect(zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, NY)).toBe(
      utc("2026-03-08T06:30:00Z"),
    );
    expect(zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 3, minute: 30 }, NY)).toBe(
      utc("2026-03-08T07:30:00Z"),
    );
    // 02:30 does not exist: the same span after the change.
    expect(zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NY)).toBe(
      utc("2026-03-08T07:30:00Z"),
    );
    // New York, 2026-11-01: 02:00 becomes 01:00, so 01:30 happens twice; the first is taken.
    expect(zonedToEpoch({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY)).toBe(
      utc("2026-11-01T05:30:00Z"),
    );
    expect(zonedToEpoch({ year: 2026, month: 11, day: 1, hour: 3 }, NY)).toBe(
      utc("2026-11-01T08:00:00Z"),
    );
  });
});

describe("startOf and addUnits", () => {
  const instant = utc("2026-05-14T15:47:31.500Z"); // Thursday; 11:47 in New York, 21:17 in Kolkata

  it("truncates on the zone's calendar", () => {
    expect(formatLocal(startOf(instant, "minute", KOLKATA), KOLKATA)).toBe(
      "2026-05-14T21:17:00.000",
    );
    expect(formatLocal(startOf(instant, "hour", KOLKATA), KOLKATA)).toBe("2026-05-14T21:00:00.000");
    expect(formatLocal(startOf(instant, "day", NY), NY)).toBe("2026-05-14T00:00:00.000");
    expect(formatLocal(startOf(instant, "week", NY), NY)).toBe("2026-05-11T00:00:00.000");
    expect(formatLocal(startOf(instant, "week", NY, 0), NY)).toBe("2026-05-10T00:00:00.000");
    expect(formatLocal(startOf(instant, "month", NY), NY)).toBe("2026-05-01T00:00:00.000");
    expect(formatLocal(startOf(instant, "quarter", NY), NY)).toBe("2026-04-01T00:00:00.000");
    expect(formatLocal(startOf(instant, "year", NY), NY)).toBe("2026-01-01T00:00:00.000");
  });

  it("puts a day's start in the zone, not in UTC", () => {
    const late = utc("2026-05-14T22:00:00Z"); // already the 15th in Kolkata
    expect(formatDay(late, KOLKATA)).toBe("2026-05-15");
    expect(startOf(late, "day", KOLKATA)).toBe(utc("2026-05-14T18:30:00Z"));
    expect(startOf(late, "day", "UTC")).toBe(utc("2026-05-14T00:00:00Z"));
  });

  it("adds calendar units, keeping the wall-clock time across clock changes", () => {
    const beforeChange = zonedToEpoch({ year: 2026, month: 3, day: 7, hour: 9 }, NY);
    expect(formatLocal(addUnits(beforeChange, 1, "day", NY), NY)).toBe("2026-03-08T09:00:00.000");
    expect(addUnits(beforeChange, 1, "day", NY) - beforeChange).toBe(23 * 3_600_000);
    // Hours and minutes are exact spans: 24 hours on from 09:00 is 10:00 the next day.
    expect(addUnits(beforeChange, 24, "hour", NY) - beforeChange).toBe(24 * 3_600_000);
    expect(formatLocal(addUnits(beforeChange, 24, "hour", NY), NY)).toBe("2026-03-08T10:00:00.000");
    expect(addUnits(beforeChange, 24 * 60, "minute", NY) - beforeChange).toBe(24 * 3_600_000);
    // An hour after 01:30 on the night New York springs forward is 03:30, and another is 04:30.
    const half = zonedToEpoch({ year: 2026, month: 3, day: 8, hour: 1, minute: 30 }, NY);
    expect(formatLocal(addUnits(half, 1, "hour", NY), NY)).toBe("2026-03-08T03:30:00.000");
    expect(formatLocal(addUnits(addUnits(half, 1, "hour", NY), 1, "hour", NY), NY)).toBe(
      "2026-03-08T04:30:00.000",
    );
    expect(formatLocal(addUnits(beforeChange, -2, "week", NY), NY)).toBe("2026-02-21T09:00:00.000");
  });

  it("clamps the day when a month is shorter", () => {
    const jan31 = zonedToEpoch({ year: 2026, month: 1, day: 31 }, "UTC");
    expect(formatDay(addUnits(jan31, 1, "month", "UTC"), "UTC")).toBe("2026-02-28");
    expect(formatDay(addUnits(jan31, 1, "quarter", "UTC"), "UTC")).toBe("2026-04-30");
    expect(formatDay(addUnits(jan31, -2, "month", "UTC"), "UTC")).toBe("2025-11-30");
    const leapDay = zonedToEpoch({ year: 2028, month: 2, day: 29 }, "UTC");
    expect(formatDay(addUnits(leapDay, 1, "year", "UTC"), "UTC")).toBe("2029-02-28");
  });
});

describe("clock buckets", () => {
  it("hold both 01:00 hours of the day New York's clocks go back in one bucket", () => {
    for (const at of ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"]) {
      expect(startOf(utc(at), "hour", NY)).toBe(utc("2026-11-01T05:00:00Z"));
      expect(shiftBucket(utc(at), 1, "hour", NY)).toBe(utc("2026-11-01T07:00:00Z"));
    }
    expect(shiftBucket(utc("2026-11-01T07:00:00Z"), -1, "hour", NY)).toBe(
      utc("2026-11-01T05:00:00Z"),
    );
    // Minutes are exact spans: the two 01:30 minutes are two buckets.
    expect(startOf(utc("2026-11-01T06:30:20Z"), "minute", NY)).toBe(utc("2026-11-01T06:30:00Z"));
  });

  it("start a day whose midnight the clock skips at the instant after the change", () => {
    // Havana goes from 00:00 to 01:00 on 8 March 2026.
    const havana = "America/Havana";
    const start = startOf(utc("2026-03-08T12:00:00Z"), "day", havana);
    expect(start).toBe(utc("2026-03-08T05:00:00Z"));
    expect(formatLocal(start, havana)).toBe("2026-03-08T01:00:00.000");
    expect(shiftBucket(start, 1, "day", havana)).toBe(utc("2026-03-09T04:00:00Z"));
    expect(shiftBucket(start, -1, "day", havana)).toBe(utc("2026-03-07T05:00:00Z"));
  });

  it("step through buckets without skipping or repeating one", () => {
    for (const zone of [NY, KOLKATA, "Asia/Tokyo", "Australia/Lord_Howe"]) {
      for (const unit of ["hour", "day", "week", "month"] as const) {
        let at = startOf(utc("2026-01-01T00:00:00Z"), unit, zone);
        for (let step = 0; step < 400; step++) {
          const next = shiftBucket(at, 1, unit, zone);
          expect(next).toBeGreaterThan(at);
          expect(startOf(next - 1, unit, zone)).toBe(at);
          expect(startOf(next, unit, zone)).toBe(next);
          // And back again: a bucket the clock skips is stepped over both ways.
          expect(shiftBucket(next, -1, unit, zone)).toBe(at);
          at = next;
        }
      }
    }
  });

  it("end a bucket at the next one's start, whatever day its weeks start on", () => {
    // From 01:00 EST the next hour starts at 03:00 EDT.
    expect(bucketEnd(utc("2026-03-08T06:00:00Z"), "hour", NY)).toBe(utc("2026-03-08T07:00:00Z"));
    // Havana's 8 March starts at 01:00 (midnight is skipped); the 9th starts at midnight.
    expect(bucketEnd(utc("2026-03-08T05:00:00Z"), "day", "America/Havana")).toBe(
      utc("2026-03-09T04:00:00Z"),
    );
    // Weeks starting on Sunday 1 March and on Monday 2 March 2026, in New York.
    expect(bucketEnd(utc("2026-03-01T05:00:00Z"), "week", NY)).toBe(utc("2026-03-08T05:00:00Z"));
    expect(bucketEnd(utc("2026-03-02T05:00:00Z"), "week", NY)).toBe(utc("2026-03-09T04:00:00Z"));
    expect(bucketEnd(utc("2026-03-01T05:00:00Z"), "month", NY)).toBe(utc("2026-04-01T04:00:00Z"));
  });

  it("start a bucket whose first reading the clock skips at the change that skips it", () => {
    // Chatham goes from 02:45 to 03:45 on 27 September 2026: its 03:00 hour holds
    // 03:45 to 03:59, from the change on. 03:00 itself reads (R2) as 04:00.
    const CHATHAM = "Pacific/Chatham";
    const change = utc("2026-09-26T14:00:00Z");
    expect(zonedToEpoch({ year: 2026, month: 9, day: 27, hour: 3 }, CHATHAM)).toBe(
      change + 15 * 60_000,
    );
    expect(clockStart({ year: 2026, month: 9, day: 27, hour: 3 }, CHATHAM)).toBe(change);
    expect(startOf(change + 5 * 60_000, "hour", CHATHAM)).toBe(change);
    expect(shiftBucket(change - 1, 1, "hour", CHATHAM)).toBe(change);
    expect(bucketEnd(change, "hour", CHATHAM)).toBe(change + 15 * 60_000);
    // A reading the clock shows starts at its first occurrence.
    expect(clockStart({ year: 2026, month: 11, day: 1, hour: 1 }, NY)).toBe(
      utc("2026-11-01T05:00:00Z"),
    );
  });

  it("know how far into a change a bucket's skipped first reading lies, for SQL to find the change", () => {
    const minutes = (zone: string) =>
      skippedLabelDistances(zone).map((distance) => distance / 60_000);
    // Chatham's 03:00 hour 15 minutes into 02:45 to 03:45; Toronto's 31 March
    // 1919 30 minutes into 23:30 to 00:30; Goose Bay's and St John's 01:00
    // and 02:00 hours into changes from 00:01 (the 1988 one of two hours).
    expect(minutes("Pacific/Chatham")).toEqual([15]);
    expect(minutes("America/Toronto")).toEqual([30]);
    expect(minutes("America/Goose_Bay")).toEqual([119, 59]);
    expect(minutes("America/St_Johns")).toEqual([119, 59]);
    // Changes that start on the hour skip no first reading but their own.
    expect(minutes(NY)).toEqual([]);
    expect(minutes("UTC")).toEqual([]);
    // The first moment is the reading read by R2, less the largest distance
    // back from which the clock reads the reading or later.
    for (const [zone, reading] of [
      ["Pacific/Chatham", { year: 2026, month: 9, day: 27, hour: 3 }],
      ["America/Toronto", { year: 1919, month: 3, day: 31 }],
      ["America/Goose_Bay", { year: 1988, month: 4, day: 3, hour: 2 }],
      ["America/Goose_Bay", { year: 1989, month: 4, day: 2, hour: 1 }],
    ] as const) {
      const read = zonedToEpoch(reading, zone);
      const wall = Date.UTC(
        reading.year,
        reading.month - 1,
        reading.day,
        "hour" in reading ? reading.hour : 0,
      );
      const back = skippedLabelDistances(zone).find(
        (distance) => read - distance + zoneOffset(read - distance, zone) >= wall,
      );
      expect({ zone, reading, start: read - (back ?? 0) }).toEqual({
        zone,
        reading,
        start: clockStart(reading, zone),
      });
      expect(back).toBeDefined();
    }
  });

  it("step back over a day the calendar skipped, in every unit, to the bucket before", () => {
    // Apia skipped 30 December 2011, Kwajalein 21 August 1993, Kiritimati
    // 31 December 1994: the clock went on by a day at once.
    const skips: [string, string][] = [
      ["Pacific/Apia", "2011-12-30T10:00:00Z"],
      ["Pacific/Kwajalein", "1993-08-21T00:00:00Z"],
      ["Pacific/Kiritimati", "1994-12-31T00:00:00Z"],
    ];
    const units = ["hour", "day", "week", "month", "quarter", "year"] as const;
    let found = 0;
    for (const [zone, near] of skips) {
      const change = clockChangesNear(utc(near), zone).find(
        (each) => each.after - each.before >= 86_400_000,
      );
      if (change === undefined) continue;
      found++;
      for (const unit of units) {
        for (const after of [0, 15 * 60_000, 3_600_000 + 1]) {
          const at = change.at + after;
          const start = startOf(at, unit, zone);
          const before = shiftBucket(at, -1, unit, zone);
          const context = { zone, unit, at: new Date(at).toISOString() };
          // The bucket before is the one holding the instant before this one starts.
          expect({ ...context, before }).toEqual({
            ...context,
            before: startOf(start - 1, unit, zone),
          });
          expect({ ...context, forward: shiftBucket(before, 1, unit, zone) }).toEqual({
            ...context,
            forward: start,
          });
          // So "the previous period" is never the current one, and never empty.
          const previous = resolveDateRange(
            { type: "relative", direction: "last", amount: 1, unit, includeCurrent: false },
            at,
            zone,
          );
          expect({ ...context, previous }).toEqual({
            ...context,
            previous: { from: before, to: start },
          });
        }
      }
    }
    // The zone data here holds Apia's skipped day at least.
    expect(found).toBeGreaterThan(0);
  });

  it("step back over the hour New York skips", () => {
    // 01:00 EST is followed by 03:00 EDT; stepping back from 03:00 lands on 02:00, which holds nothing.
    expect(shiftBucket(utc("2026-03-08T07:00:00Z"), -1, "hour", NY)).toBe(
      utc("2026-03-08T06:00:00Z"),
    );
    expect(shiftBucket(utc("2026-03-08T06:00:00Z"), 1, "hour", NY)).toBe(
      utc("2026-03-08T07:00:00Z"),
    );
    // "The previous hour" at 03:30 EDT is the 01:00 EST hour.
    expect(
      resolveDateRange(
        { type: "relative", direction: "last", amount: 1, unit: "hour", includeCurrent: false },
        utc("2026-03-08T07:30:00Z"),
        NY,
      ),
    ).toEqual({ from: utc("2026-03-08T06:00:00Z"), to: utc("2026-03-08T07:00:00Z") });
  });
});

describe("parseTime", () => {
  it("refuses days and times the calendar does not have", () => {
    for (const text of [
      "2026-02-29",
      "2026-02-30",
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026-01-01T24:00",
      "2026-01-01T10:60",
      "2026-01-01T10:00:60",
      "2026-01-01T10:00+15:00",
      "March 1, 2026",
      "2026-03-01T09:15:00 GMT",
    ]) {
      expect({ text, epoch: parseTime(text, NY) }).toEqual({ text, epoch: null });
    }
    expect(parseTime("2028-02-29", "UTC")).toBe(utc("2028-02-29T00:00:00Z"));
  });

  it("reads years 0 to 99 as themselves", () => {
    expect(new Date(parseTime("0050-06-01", "UTC") as number).toISOString()).toBe(
      "0050-06-01T00:00:00.000Z",
    );
    expect(zonedToEpoch({ year: 99, month: 12, day: 31 }, "UTC")).toBe(utc("0099-12-31T00:00:00Z"));
    expect(formatDay(zonedToEpoch({ year: 5, month: 3, day: 1 }, KOLKATA), KOLKATA)).toBe(
      "0005-03-01",
    );
  });

  it("reads days, local date-times, and instants", () => {
    expect(parseTime("2026-03-01", KOLKATA)).toBe(utc("2026-02-28T18:30:00Z"));
    expect(parseTime("2026-03-01T09:15", NY)).toBe(utc("2026-03-01T14:15:00Z"));
    expect(parseTime("2026-03-01 09:15:30.5", NY)).toBe(utc("2026-03-01T14:15:30.500Z"));
    expect(parseTime("2026-03-01T09:15:00Z", NY)).toBe(utc("2026-03-01T09:15:00Z"));
    expect(parseTime("2026-03-01T09:15:00+05:30", NY)).toBe(utc("2026-03-01T03:45:00Z"));
    expect(parseTime("2026-03-01T09:15:00+0530", NY)).toBe(utc("2026-03-01T03:45:00Z"));
    expect(parseTime("2026-03-01T09:15:00-05", NY)).toBe(utc("2026-03-01T14:15:00Z"));
    expect(parseTime("not a date", NY)).toBeNull();
  });
});

describe("resolveDateRange", () => {
  const now = utc("2026-05-14T15:47:31Z"); // Thursday 14 May, 11:47 in New York
  const local = (range: { from: number | null; to: number | null }) => ({
    from: range.from === null ? null : formatLocal(range.from, NY).slice(0, 16),
    to: range.to === null ? null : formatLocal(range.to, NY).slice(0, 16),
  });

  it("counts whole units back from the current one", () => {
    expect(
      local(
        resolveDateRange(
          { type: "relative", direction: "last", amount: 7, unit: "day", includeCurrent: false },
          now,
          NY,
        ),
      ),
    ).toEqual({ from: "2026-05-07T00:00", to: "2026-05-14T00:00" });
    expect(
      local(
        resolveDateRange(
          { type: "relative", direction: "last", amount: 7, unit: "day", includeCurrent: true },
          now,
          NY,
        ),
      ),
    ).toEqual({ from: "2026-05-07T00:00", to: "2026-05-15T00:00" });
    expect(
      local(
        resolveDateRange(
          { type: "relative", direction: "last", amount: 3, unit: "month", includeCurrent: false },
          now,
          NY,
        ),
      ),
    ).toEqual({ from: "2026-02-01T00:00", to: "2026-05-01T00:00" });
  });

  it("gives the current unit and the units ahead", () => {
    expect(
      local(
        resolveDateRange(
          {
            type: "relative",
            direction: "current",
            amount: 1,
            unit: "quarter",
            includeCurrent: false,
          },
          now,
          NY,
        ),
      ),
    ).toEqual({ from: "2026-04-01T00:00", to: "2026-07-01T00:00" });
    expect(
      local(
        resolveDateRange(
          {
            type: "relative",
            direction: "current",
            amount: 1,
            unit: "week",
            includeCurrent: false,
          },
          now,
          NY,
          0,
        ),
      ),
    ).toEqual({ from: "2026-05-10T00:00", to: "2026-05-17T00:00" });
    expect(
      local(
        resolveDateRange(
          { type: "relative", direction: "next", amount: 2, unit: "week", includeCurrent: false },
          now,
          NY,
        ),
      ),
    ).toEqual({ from: "2026-05-18T00:00", to: "2026-06-01T00:00" });
  });

  it("includes a named last day whole, and leaves open ends open", () => {
    expect(
      local(resolveDateRange({ type: "absolute", from: "2026-01-01", to: "2026-01-31" }, now, NY)),
    ).toEqual({
      from: "2026-01-01T00:00",
      to: "2026-02-01T00:00",
    });
    expect(
      local(resolveDateRange({ type: "absolute", from: null, to: "2026-01-31T12:00" }, now, NY)),
    ).toEqual({
      from: null,
      to: "2026-01-31T12:00",
    });
  });
});
