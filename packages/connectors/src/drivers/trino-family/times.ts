import { keptInstant } from "../../keep.ts";

/** Finer than a nanosecond, which nothing Novi reads times with takes, cut away. */
export const toNanoseconds = (text: string): string => text.replace(/(\.\d{9})\d+/, "$1");

/** A time of day without the zeros a type of more digits writes after it: `13:45:30`, not `13:45:30.000000`. */
export const clockTime = (text: string): string => text.replace(/(\.\d*[1-9])0+$|\.0+$/, "$1");

/**
 * An instant as ISO text with its offset. Trino writes one in the zone it
 * is stored with: `… UTC`, `… +05:30`, or `… America/New_York`. Of the two
 * instants a named zone shows one reading for when its clocks go back, the
 * first is read; statements Novi compiles have every instant on UTC.
 */
export function instant(text: string): string {
  const [, reading = text, zone = ""] = /^(\S+ \S+) (\S+)$/.exec(text) ?? [];
  if (zone === "" || zone === "UTC" || zone === "Z") return `${toNanoseconds(reading)}Z`;
  if (/^[+-]\d{2}:\d{2}$/.test(zone)) return toNanoseconds(reading) + zone;
  try {
    return keptInstant(toNanoseconds(reading), zone) ?? text;
  } catch {
    // A zone this server's own tables do not have: the text is no time Novi reads, and is said to be none.
    return text;
  }
}
