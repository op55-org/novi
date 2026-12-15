import { z } from "zod";
import { clockStart, zonedParts } from "./time.ts";

const minute = z.int().min(0).max(59);
const time = { hour: z.int().min(0).max(23), minute };
/** Local calendar readings in the report zone. Sunday is day zero. */
export const scheduleSchema = z.discriminatedUnion("frequency", [
  z.strictObject({ frequency: z.literal("hourly"), minute }),
  z.strictObject({ frequency: z.literal("daily"), ...time }),
  z.strictObject({
    frequency: z.literal("weekly"),
    ...time,
    days: z
      .array(z.int().min(0).max(6))
      .min(1)
      .max(7)
      .refine((days) => new Set(days).size === days.length),
  }),
  z.strictObject({
    frequency: z.literal("monthly"),
    ...time,
    day: z.union([z.int().min(1).max(31), z.literal("last")]),
  }),
]);
/** A repeating time on the installation's calendar. */
export type Schedule = z.infer<typeof scheduleSchema>;

/**
 * First occurrence strictly after an instant, in milliseconds. Hourly follows elapsed minutes. For calendar
 * schedules, clockStart gives the first copy of a repeated
 * minute and the first real minute after a gap. Coincident times count once.
 */
export function nextOccurrence(schedule: Schedule, zone: string, after: number): number {
  if (schedule.frequency === "hourly") {
    // A change of offset can split an hour or repeat only part of it.
    const minute = 60_000;
    for (
      let at = (Math.floor(after / minute) + 1) * minute;
      at <= after + 24 * 60 * minute;
      at += minute
    ) {
      if (zonedParts(at, zone).minute === schedule.minute) return at;
    }
    throw new RangeError("Choose a valid minute and starting date.");
  }
  const p = zonedParts(after, zone);
  const date = new Date(Date.UTC(p.year, p.month - 1, p.day));
  for (let offset = 0; offset <= 62; offset++, date.setUTCDate(date.getUTCDate() + 1)) {
    const year = date.getUTCFullYear(),
      month = date.getUTCMonth() + 1,
      day = date.getUTCDate();
    if (schedule.frequency === "weekly" && !schedule.days.includes(date.getUTCDay())) continue;
    if (schedule.frequency === "monthly") {
      const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
      if (day !== Math.min(last, schedule.day === "last" ? last : schedule.day)) continue;
    }
    const at = clockStart({ year, month, day, hour: schedule.hour, minute: schedule.minute }, zone);
    if (at > after) return at;
  }
  throw new RangeError("Choose a valid schedule and starting date.");
}
