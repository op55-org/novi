import { describe, expect, it } from "vitest";
import {
  formatLocal,
  parseTime,
  SQLITE_ZONE_FUNCTIONS,
  type ZoneClock,
  zoneClockSource,
} from "../src/index.ts";

/** The clock as a worker thread gets it: evaluated from its source text, with no modules. */
function clockFromSource(): ZoneClock {
  return new Function(
    `var __name = (target) => target; return ${zoneClockSource()};`,
  )() as ZoneClock;
}

const INSTANTS = [
  Date.UTC(2026, 2, 29, 0, 59, 59, 999), // Europe: the hour before clocks go forward
  Date.UTC(2026, 2, 29, 1, 0, 0, 0),
  Date.UTC(2026, 9, 25, 0, 30), // Europe: clocks go back
  Date.UTC(2026, 9, 25, 1, 30),
  Date.UTC(1969, 11, 31, 23, 59, 59, 1),
  Date.UTC(2024, 1, 29, 12),
];
const ZONES = ["UTC", "Europe/Podgorica", "America/New_York", "Asia/Kathmandu", "Pacific/Chatham"];

describe("the zone clock", () => {
  it("runs from its source text alone, agreeing with core's time functions", () => {
    const clock = clockFromSource();
    for (const zone of ZONES) {
      for (const instant of INSTANTS) {
        const local = formatLocal(instant, zone);
        expect(clock.formatLocal(instant, zone)).toBe(local);
        expect(clock.parseTime(local, zone)).toBe(parseTime(local, zone));
      }
    }
  });

  it("gives SQLite wall-clock text and instants, and null for arguments of the wrong kind", () => {
    const instant = Date.UTC(2026, 6, 1, 22, 15, 30, 250);
    expect(SQLITE_ZONE_FUNCTIONS.novi_to_zone(instant, "Europe/Podgorica")).toBe(
      "2026-07-02 00:15:30.250",
    );
    expect(SQLITE_ZONE_FUNCTIONS.novi_to_zone(BigInt(instant), "UTC")).toBe(
      "2026-07-01 22:15:30.250",
    );
    expect(
      SQLITE_ZONE_FUNCTIONS.novi_from_zone("2026-07-02 00:15:30.250", "Europe/Podgorica"),
    ).toBe(instant);
    // Text with an offset is that instant, whatever the zone.
    expect(SQLITE_ZONE_FUNCTIONS.novi_from_zone("2026-07-01T22:15:30.250Z", "Asia/Tokyo")).toBe(
      instant,
    );
    expect(SQLITE_ZONE_FUNCTIONS.novi_to_zone("soon", "UTC")).toBeNull();
    expect(SQLITE_ZONE_FUNCTIONS.novi_from_zone(12, "UTC")).toBeNull();
    const fromSource = clockFromSource().sqlite;
    expect(fromSource.novi_to_zone(instant, "America/New_York")).toBe(
      SQLITE_ZONE_FUNCTIONS.novi_to_zone(instant, "America/New_York"),
    );
  });
});
