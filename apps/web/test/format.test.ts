import { describe, expect, it } from "vitest";
import { formatAsOf } from "../src/i18n/format.ts";

describe("how old data is, written", () => {
  const now = new Date("2026-12-10T12:00:00Z");

  it("is in the zone it is given, which decides whether it was the same day", () => {
    const lateTonight = "2026-12-10T23:30:00Z";
    expect(formatAsOf(lateTonight, { timeZone: "UTC", now })).toMatch(/^11:30\sPM$/);
    expect(formatAsOf(lateTonight, { timeZone: "America/Los_Angeles", now })).toMatch(/^3:30\sPM$/);
    // Already the next day there, as `now` is: the time alone.
    expect(formatAsOf(lateTonight, { timeZone: "Pacific/Kiritimati", now })).toMatch(/^1:30\sPM$/);

    const yesterday = "2026-12-09T23:30:00Z";
    expect(formatAsOf(yesterday, { timeZone: "UTC", now })).toMatch(/^Dec 9, 11:30\sPM$/);
    // There it was the day before now's: the date too.
    expect(formatAsOf(yesterday, { timeZone: "Pacific/Kiritimati", now })).toMatch(
      /^Dec 10, 1:30\sPM$/,
    );
  });

  it("names the year only when it is another", () => {
    expect(formatAsOf("2025-12-31T08:00:00Z", { timeZone: "UTC", now })).toMatch(/2025/);
    expect(formatAsOf("2026-01-02T08:00:00Z", { timeZone: "UTC", now })).not.toMatch(/2026/);
  });
});
