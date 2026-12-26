import { describe, expect, it } from "vitest";
import {
  addUnits,
  formatLocal,
  parseTime,
  SQLITE_FUNCTIONS,
  type SqliteFunctions,
  sqliteFunctionsSource,
  type ZoneClock,
  zoneClockSource,
} from "../src/index.ts";

/** The clock as a worker thread gets it: evaluated from its source text, with no modules. */
function clockFromSource(): ZoneClock {
  return new Function(
    `var __name = (target) => target; return ${zoneClockSource()};`,
  )() as ZoneClock;
}

/** The SQLite functions as a worker thread gets them. */
function functionsFromSource(): SqliteFunctions {
  return new Function(
    `var __name = (target) => target; return ${sqliteFunctionsSource()};`,
  )() as SqliteFunctions;
}

const { scalar } = SQLITE_FUNCTIONS;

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
    expect(scalar.novi_to_zone?.(instant as never, "Europe/Podgorica" as never)).toBe(
      "2026-07-02 00:15:30.250",
    );
    expect(scalar.novi_to_zone?.(BigInt(instant) as never, "UTC" as never)).toBe(
      "2026-07-01 22:15:30.250",
    );
    expect(
      scalar.novi_from_zone?.("2026-07-02 00:15:30.250" as never, "Europe/Podgorica" as never),
    ).toBe(instant);
    // Text with an offset is that instant, whatever the zone.
    expect(
      scalar.novi_from_zone?.("2026-07-01T22:15:30.250Z" as never, "Asia/Tokyo" as never),
    ).toBe(instant);
    expect(scalar.novi_to_zone?.("soon" as never, "UTC" as never)).toBeNull();
    expect(scalar.novi_from_zone?.(12 as never, "UTC" as never)).toBeNull();
    const fromSource = functionsFromSource();
    expect(Object.keys(fromSource.scalar)).toEqual(Object.keys(scalar));
    expect(Object.keys(fromSource.aggregate)).toEqual(Object.keys(SQLITE_FUNCTIONS.aggregate));
    expect(fromSource.scalar.novi_to_zone?.(instant as never, "America/New_York" as never)).toBe(
      scalar.novi_to_zone?.(instant as never, "America/New_York" as never),
    );
  });

  it("reads the ends of the calendar a Date holds as Intl does, and past them gives no time", () => {
    const clock = clockFromSource();
    const end = 8.64e15;
    expect(clock.zonedParts(end, "Asia/Tokyo")).toMatchObject({
      year: 275760,
      month: 9,
      day: 13,
      hour: 9,
    });
    expect(clock.zonedParts(end, "America/New_York")).toMatchObject({ day: 12, hour: 20 });
    // 271822 BC is the year -271821; New York's clock then is its mean solar time.
    expect(clock.zonedParts(-end, "America/New_York")).toMatchObject({
      year: -271821,
      month: 4,
      day: 19,
      hour: 19,
      minute: 3,
      second: 58,
    });
    expect(clock.zoneOffset(end + 1, "Asia/Tokyo")).toBeNaN();
    expect(clock.parseTime("275760-09-13", "America/New_York")).toBeNull();
  });

  it("moves an instant by days and months on a zone's clock as core does, in SQLite's years", () => {
    const move = functionsFromSource().scalar.novi_move_local as (
      ...args: unknown[]
    ) => number | null;
    for (const zone of ZONES) {
      for (const instant of INSTANTS) {
        for (const amount of [-400, -31, -1, 0, 1, 2, 30, 1000]) {
          expect(move(instant, amount, "day", zone)).toBe(addUnits(instant, amount, "day", zone));
          expect(move(BigInt(instant), BigInt(amount), "month", zone)).toBe(
            addUnits(instant, amount, "month", zone),
          );
        }
      }
    }
    // A month on from January 31 is the last of February.
    expect(move(Date.UTC(2024, 0, 31, 12), 1, "month", "UTC")).toBe(Date.UTC(2024, 1, 29, 12));
    // SQLite's own arithmetic gives missing past 9999 and before the year 0.
    const last = Date.UTC(9999, 11, 31, 12);
    expect(move(last, 1, "day", "UTC")).toBeNull();
    expect(move(last, 0, "day", "UTC")).toBe(last);
    const first = new Date(0).setUTCFullYear(0, 0, 1);
    expect(move(first, -1, "day", "UTC")).toBeNull();
    expect(move(first, 1, "month", "UTC")).toBe(new Date(0).setUTCFullYear(0, 1, 1));
    expect(move(instant(), 1, "week", "UTC")).toBeNull();
    expect(move("soon", 1, "day", "UTC")).toBeNull();
    expect(move(last, null, "day", "UTC")).toBeNull();
  });
});

const instant = () => Date.UTC(2026, 6, 1);

describe("the other SQLite functions", () => {
  it("checks an expression before coercion without rounding a large integer", () => {
    for (const functions of [SQLITE_FUNCTIONS, functionsFromSource()]) {
      const check = functions.scalar.novi_checked as (...args: unknown[]) => unknown;
      expect(check(null, "integer", 2n, 3n)).toBeNull();
      expect(check(2.0, "integer", 2n, 3n)).toBe(2n);
      expect(check(2.0, "float", 2n, 3n)).toBe(2.0);
      expect(check(9007199254740993n, "integer", 2n, 3n)).toBe(9007199254740993n);
      expect(check(5n, "float", 2n, 3n)).toBe(5n);
      expect(check("0008", "string", 2n, 3n)).toBe("0008");
      for (const value of ["0008", "not known", 120.5, new Uint8Array([2])]) {
        expect(() => check(value, "integer", 2n, 3n)).toThrow(
          expect.objectContaining({
            nativeType: functions.valueType(value),
            nativeSource: 2,
            nativeColumn: 3,
          }),
        );
      }
    }
  });
  const call = (name: string, ...args: unknown[]) =>
    (scalar[name] as (...values: unknown[]) => unknown)(...args);

  it("read ISO text value by value: an offset is an instant, its absence a reading of the zone", () => {
    const ny = "America/New_York";
    expect(call("novi_iso_instant", "2026-03-08T07:30:00Z", ny)).toBe(Date.UTC(2026, 2, 8, 7, 30));
    expect(call("novi_iso_instant", "2026-03-08T03:30:00-04:00", ny)).toBe(
      Date.UTC(2026, 2, 8, 7, 30),
    );
    expect(call("novi_iso_instant", "2026-03-08 01:30", ny)).toBe(Date.UTC(2026, 2, 8, 6, 30));
    expect(call("novi_iso_instant", " 2026-03-08", ny)).toBeNull();
    expect(call("novi_iso_instant", "2026-02-30", ny)).toBeNull();
    expect(call("novi_iso_instant", "now", ny)).toBeNull();
  });

  it("fold case as Unicode simple case folding does", () => {
    const same = (a: string, b: string) => call("novi_fold", a) === call("novi_fold", b);
    expect(same("École", "éCOLE")).toBe(true);
    expect(same("ſ", "S")).toBe(true);
    expect(same("ς", "Σ")).toBe(true);
    expect(same("µ", "Μ")).toBe(true);
    expect(same("ẞ", "ß")).toBe(true);
    expect(same("İ", "i")).toBe(false);
    expect(same("ß", "ss")).toBe(false);
  });

  it("read numbers in the grammar of to-number only", () => {
    expect(call("novi_to_number", "+1")).toBe(1);
    expect(call("novi_to_number", " -2.5e3 ")).toBe(-2500);
    expect(call("novi_to_number", ".5")).toBe(0.5);
    for (const text of ["1_000", "0x10", "inf", "1e400", "", "1e1000", "1,5"]) {
      expect({ text, value: call("novi_to_number", text) }).toEqual({ text, value: null });
    }
    expect(call("novi_to_number", 7)).toBe(7);
  });

  it("round halves away from zero, with negative digits", () => {
    expect(call("novi_round", 2.5, 0)).toBe(3);
    expect(call("novi_round", -2.5, 0)).toBe(-3);
    expect(call("novi_round", 0.125, 2)).toBe(0.13);
    expect(call("novi_round", 2.675, 2)).toBe(2.68);
    expect(call("novi_round", 1234.56, -2)).toBe(1200);
    expect(call("novi_round", -1250, -2)).toBe(-1300);
    expect(call("novi_round", 1250n, -2)).toBe(1300n);
    expect(call("novi_round", -0.001, 2)).toBe(0);
    expect(call("novi_round", 9007199254740993n, -1)).toBe(9007199254740990n);
  });

  it("compute the sample variance without cancelling", () => {
    const run = (name: string, values: unknown[]) => {
      const aggregate = SQLITE_FUNCTIONS.aggregate[name];
      if (!aggregate) throw new Error(name);
      let state = aggregate.start();
      for (const value of values) state = aggregate.step(state as never, value);
      return aggregate.result(state as never);
    };
    const shifted = [2.5, -2.5, 0, null, 9].map((value) => (value === null ? null : value + 1e9));
    expect(run("novi_var_samp", shifted)).toBeCloseTo(24.416666666666668, 9);
    expect(run("novi_stddev_samp", shifted)).toBeCloseTo(Math.sqrt(24.416666666666668), 9);
    expect(run("novi_var_samp", [1])).toBeNull();
  });
});
