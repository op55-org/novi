import { param, type Sql, sql } from "../sql.ts";

/**
 * Wall-clock times read as instants on an engine that documents what
 * `CONVERT_TIMEZONE` gives from UTC, but not what it gives from a zone for
 * a reading a clock change skips or shows twice (Redshift, Snowflake). Every
 * conversion here is from UTC, the direction that has one answer, so the
 * rule of `TimeDialect.fromLocal` holds whatever the engine does the other
 * way. Instants and readings are the engine's timestamps without a zone, an
 * instant holding its UTC reading; both engines write the functions used
 * alike.
 */

/** An instant's UTC reading as the reading of `zone`'s clock. */
export const zoneReading = (instant: Sql, zone: string): Sql =>
  sql`CONVERT_TIMEZONE('UTC', ${param(zone, "zone")}, ${instant})`;

/**
 * A wall-clock time in `zone` as an instant, by the rule of
 * `TimeDialect.fromLocal`: the reading read with the offset a day before
 * (`first`) and a day after (`second`). Away from a change they agree. When
 * clocks go back, `first` is the first of two instants while it still shows
 * the reading; when they go forward, a skipped reading shows on neither, and
 * `first` is the reading with the offset before the change.
 */
export function readingToUtc(local: Sql, zone: string): Sql {
  if (zone === "UTC") return local;
  const { first, second } = readWithOffsets(local, zone);
  return sql`(CASE WHEN ${zoneReading(first, zone)} <> ${local} AND ${zoneReading(second, zone)} = ${local} THEN ${second} ELSE ${first} END)`;
}

/** `local` read with the offset a day before (`first`) and a day after (`second`), as `readingToUtc` says. */
function readWithOffsets(local: Sql, zone: string): { first: Sql; second: Sql } {
  const offset = (instant: Sql) =>
    sql`DATEDIFF('second', ${instant}, ${zoneReading(instant, zone)})`;
  const back = (seconds: Sql) => sql`DATEADD('second', CAST(- ${seconds} AS INTEGER), ${local})`;
  return {
    first: back(offset(sql`DATEADD('day', -1, ${local})`)),
    second: back(offset(sql`DATEADD('day', 1, ${local})`)),
  };
}

/**
 * `TimeDialect.shownLocal`, with conversions from UTC alone, as
 * `readingToUtc`. A reading `second` shows is one the zone shows (its second
 * instant when it shows it twice). Any other is one it skips, or one in
 * the day before a change, where `second` has the offset after the change;
 * `first` has the offset before, so it shows the reading in the second
 * case and the reading past the change in the first.
 */
export function shownReading(local: Sql, zone: string): Sql {
  const { first, second } = readWithOffsets(local, zone);
  return sql`(CASE WHEN ${zoneReading(second, zone)} = ${local} THEN ${local} ELSE ${zoneReading(first, zone)} END)`;
}
