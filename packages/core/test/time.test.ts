import { describe, expect, it } from "vitest";
import {
  addUnits,
  formatDay,
  formatLocal,
  parseTime,
  resolveDateRange,
  startOf,
  zonedParts,
  zonedToEpoch,
  zoneOffset,
} from "../src/index.ts";

const NY = "America/New_York";
const KOLKATA = "Asia/Kolkata";
const utc = (text: string) => Date.parse(text);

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
    expect(addUnits(beforeChange, 24, "hour", NY) - beforeChange).toBe(24 * 3_600_000);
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

describe("parseTime", () => {
  it("reads days, local date-times, and instants", () => {
    expect(parseTime("2026-03-01", KOLKATA)).toBe(utc("2026-02-28T18:30:00Z"));
    expect(parseTime("2026-03-01T09:15", NY)).toBe(utc("2026-03-01T14:15:00Z"));
    expect(parseTime("2026-03-01 09:15:30.5", NY)).toBe(utc("2026-03-01T14:15:30.500Z"));
    expect(parseTime("2026-03-01T09:15:00Z", NY)).toBe(utc("2026-03-01T09:15:00Z"));
    expect(parseTime("2026-03-01T09:15:00+05:30", NY)).toBe(utc("2026-03-01T03:45:00Z"));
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
