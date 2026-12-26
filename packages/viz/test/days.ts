/**
 * The calendar days instants fall on, by the suite's own arithmetic: read
 * off `Intl`'s clock of a zone, and counted from 1970-01-01, never by the
 * functions of `@novi/core` a chart lays its days out with.
 */

const CLOCKS = new Map<string, Intl.DateTimeFormat>();

/** The day an instant falls on in a zone, counted from 1970-01-01. */
export function dayOf(epochMs: number, timeZone: string): number {
  let clock = CLOCKS.get(timeZone);
  if (clock === undefined) {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone,
      calendar: "iso8601",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
    CLOCKS.set(timeZone, clock);
  }
  const parts = clock.formatToParts(new Date(epochMs));
  const part = (type: string) =>
    Number(parts.find((one) => one.type === type)?.value ?? Number.NaN);
  return Date.UTC(part("year"), part("month") - 1, part("day")) / 86_400_000;
}

/** Its day of the week, 0 for Sunday: 1970-01-01 was a Thursday. */
export const weekdayOf = (day: number): number => (((day + 4) % 7) + 7) % 7;

/** Its month, counted from January 1970, and its day of the month. */
export function monthOf(day: number): { month: number; date: number } {
  const at = new Date(day * 86_400_000);
  return {
    month: (at.getUTCFullYear() - 1970) * 12 + at.getUTCMonth(),
    date: at.getUTCDate(),
  };
}
