import type { ViewReading } from "@novi/core";
import { dataAsOf, formatAsOf } from "../../../i18n/format.ts";
import { locale, t } from "../../../i18n/index.ts";

/**
 * Every word a table that reads on says of itself, in one place: the
 * line under it, and what it says where a window failed or its reading
 * ended. The grid writes some words of its own that Novi cannot set yet
 * (a row that failed to load); a refusal's sentence is Novi's, and comes
 * after those in the line.
 */

/** What the line under a table that reads on says, part by part. */
export interface ReadingLine {
  /** How many rows: exactly where the end was read, "about" by the engine's statistics, else nothing. */
  rows: string | null;
  /** What the rows are of: a synced source's copy, or since when a database is being read. */
  when: string | null;
}

/**
 * The line under a table that reads on. `total` is the number of rows
 * once the grid has read to the end of an ungrouped list, else null. A
 * live database is read over the minutes the person scrolls, so the line
 * says since when, never one instant for every row.
 */
export function readingLine(
  reading: ViewReading | null,
  total: number | null,
  timeZone: string,
): ReadingLine {
  let rows: string | null = null;
  if (total !== null) rows = t("{count} rows", { count: total });
  else if (reading !== null && reading.estimate !== null) {
    const amount = new Intl.NumberFormat(locale(), {
      notation: "compact",
      compactDisplay: "long",
      maximumSignificantDigits: 2,
    }).format(reading.estimate);
    rows = t("About {amount} rows", { amount });
  }
  let when: string | null = null;
  if (reading !== null) {
    when =
      reading.asOf !== undefined
        ? dataAsOf({ asOf: reading.asOf, timeZone })
        : t("Read since {when}", { when: formatAsOf(reading.startedAt, { timeZone }) });
  }
  return { rows, when };
}

/** Where the rows read so far no longer stand together with rows read now. */
export const outOfDateText = (): string => t("These rows are out of date.");

/** Where a part of the table could not be read: why, in the server's words where it gave some. */
export const failedText = (reason: string): string =>
  t("Some rows could not be read. {reason}", { reason });
