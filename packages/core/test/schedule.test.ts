import { describe, expect, it } from "vitest";
import { nextOccurrence, type Schedule } from "../src/index.ts";

describe("next report in New York", () => {
  const cases: [Schedule, string, string][] = [
    [{ frequency: "daily", hour: 2, minute: 30 }, "2026-03-08T06:59Z", "2026-03-08T07:00Z"],
    [{ frequency: "hourly", minute: 30 }, "2026-03-08T06:30Z", "2026-03-08T07:00Z"],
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
    [{ frequency: "hourly", minute: 30 }, "2026-11-01T06:01Z", "2026-11-01T07:30Z"],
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
