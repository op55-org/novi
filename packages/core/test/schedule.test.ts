import { describe, expect, it } from "vitest";
import { nextOccurrence, type Schedule } from "../src/index.ts";

describe("next report in New York", () => {
  const cases: [Schedule, string, string][] = [
    [{ frequency: "daily", hour: 2, minute: 30 }, "2026-03-08T06:59Z", "2026-03-08T07:00Z"],
    [{ frequency: "hourly", minute: 30 }, "2026-03-08T06:30Z", "2026-03-08T07:30Z"],
    [{ frequency: "hourly", minute: 30 }, "2026-03-08T07:00Z", "2026-03-08T07:30Z"],
    [
      { frequency: "weekly", days: [0, 2], hour: 1, minute: 15 },
      "2026-11-01T04:00Z",
      "2026-11-01T05:15Z",
    ],
    [
      { frequency: "weekly", days: [0, 2], hour: 1, minute: 15 },
      "2026-11-01T05:15Z",
      "2026-11-03T06:15Z",
    ],
    [{ frequency: "hourly", minute: 30 }, "2026-11-01T06:01Z", "2026-11-01T06:30Z"],
    [
      { frequency: "monthly", day: 31, hour: 8, minute: 0 },
      "2028-02-01T12:00Z",
      "2028-02-29T13:00Z",
    ],
    [
      { frequency: "monthly", day: "last", hour: 8, minute: 0 },
      "2026-02-01T12:00Z",
      "2026-02-28T13:00Z",
    ],
    [
      { frequency: "monthly", day: 1, hour: 8, minute: 0 },
      "2026-12-31T12:00Z",
      "2027-01-01T13:00Z",
    ],
  ];
  it.each(cases)("%j after %s", (schedule, after, next) =>
    expect(nextOccurrence(schedule, "America/New_York", Date.parse(after))).toBe(Date.parse(next)),
  );
});

describe("calendar schedules keep the first real minute, hourly schedules follow the clock", () => {
  const changes: [string, string, number, number, number, string, string, string][] = [
    // zone, start, day, hour, minute, calendar, hourly before, hourly after
    [
      "America/New_York",
      "2026-03-08T00:00Z",
      8,
      2,
      30,
      "2026-03-08T07:00Z",
      "2026-03-08T06:30Z",
      "2026-03-08T07:30Z",
    ],
    [
      "America/New_York",
      "2026-11-01T00:00Z",
      1,
      1,
      30,
      "2026-11-01T05:30Z",
      "2026-11-01T05:30Z",
      "2026-11-01T06:30Z",
    ],
    [
      "Australia/Lord_Howe",
      "2026-10-03T14:00Z",
      4,
      2,
      15,
      "2026-10-03T15:30Z",
      "2026-10-03T14:45Z",
      "2026-10-03T16:15Z",
    ],
    [
      "Australia/Lord_Howe",
      "2026-04-04T14:00Z",
      5,
      1,
      45,
      "2026-04-04T14:45Z",
      "2026-04-04T14:45Z",
      "2026-04-04T15:15Z",
    ],
    [
      "America/Havana",
      "2026-03-08T03:00Z",
      8,
      0,
      17,
      "2026-03-08T05:00Z",
      "2026-03-08T04:17Z",
      "2026-03-08T05:17Z",
    ],
    [
      "America/Havana",
      "2026-11-01T03:00Z",
      1,
      0,
      17,
      "2026-11-01T04:17Z",
      "2026-11-01T04:17Z",
      "2026-11-01T05:17Z",
    ],
    [
      "Asia/Kolkata",
      "2026-03-07T12:00Z",
      8,
      0,
      17,
      "2026-03-07T18:47Z",
      "2026-03-07T18:47Z",
      "2026-03-07T19:47Z",
    ],
    [
      "Asia/Kolkata",
      "2026-10-31T12:00Z",
      1,
      0,
      17,
      "2026-10-31T18:47Z",
      "2026-10-31T18:47Z",
      "2026-10-31T19:47Z",
    ],
    [
      "Pacific/Apia",
      "2011-12-29T20:00Z",
      30,
      9,
      30,
      "2011-12-30T10:00Z",
      "2011-12-30T09:30Z",
      "2011-12-30T10:30Z",
    ],
  ];
  it.each(changes)("%s from %s", (zone, start, day, hour, minute, first, before, after) => {
    const calendars: Schedule[] = [
      { frequency: "daily", hour, minute },
      { frequency: "weekly", hour, minute, days: [day === 30 ? 5 : 0] },
      { frequency: "monthly", hour, minute, day },
    ];
    for (const schedule of calendars) {
      expect(nextOccurrence(schedule, zone, Date.parse(start))).toBe(Date.parse(first));
      expect(nextOccurrence(schedule, zone, Date.parse(first))).toBeGreaterThan(
        Date.parse(first) + 3600000,
      );
    }
    expect(nextOccurrence({ frequency: "hourly", minute }, zone, Date.parse(before))).toBe(
      Date.parse(after),
    );
  });
  for (const [year, month] of [
    [2027, 0],
    [2027, 1],
    [2027, 3],
    [2028, 1],
  ] as const) {
    it.each([29, 30, 31, "last", 1] as const)(`Kolkata ${year}-${month + 1} day %s`, (day) => {
      const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      const schedule: Schedule = { frequency: "monthly", day, hour: 8, minute: 37 };
      const expected = Date.UTC(year, month, day === "last" ? last : Math.min(last, day), 3, 7);
      const next = (after: number) => nextOccurrence(schedule, "Asia/Kolkata", after);
      expect(next(Date.UTC(year, month, 1) - 19800000)).toBe(expected);
      expect(next(expected - 1)).toBe(expected);
      expect(next(expected)).toBeGreaterThan(expected);
    });
  }
});
