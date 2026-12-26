import type { Compiled, Presence } from "../dialect.ts";
import { type Sql, sql } from "../sql.ts";

/**
 * Whether a value that is there reads as one. An engine can keep a time no
 * result shows: a day past the last one a result's calendar has, a count of
 * seconds no clock holds, text in a column of dates. It reads as blank, so
 * it is missing to the person, and the one test here (`Compiled.present`)
 * decides so for everything that tells a missing value from one that is
 * there: a filter, a list of values, a count, and a group.
 *
 * A comparison keeps its bounds on the column itself, which an index
 * serves, and adds the test beside them only where a value the bounds let
 * through might not read (`TimeOps.compare`). The other uses take the value
 * made missing (`readable`).
 */

/** The test that `value` reads, on the column it is kept in; undefined where whatever is there reads. */
export const presence = (value: Pick<Compiled, "present">): Sql | undefined =>
  value.present?.test(value.present.column);

/** `value` as the person sees it: missing where it reads as blank. */
export function readable(value: Compiled): Compiled {
  const test = presence(value);
  if (test === undefined) return value;
  return { ...value, sql: sql`CASE WHEN ${test} THEN ${value.sql} END`, present: undefined };
}

/**
 * `value` as a select passes it on to the select or step around it. A
 * column passed on as it is kept keeps its test, which is made there of the
 * column passed (`presentAt`), so an engine can still serve what is asked
 * of it there by the column's index. A value converted or computed from one
 * is made missing first, since the test is of the column it came from.
 */
export const passedOn = (value: Compiled): Compiled =>
  value.present === undefined || value.present.column === value.sql ? value : readable(value);

/** The test of a value passed on (`passedOn`), of `column`, which holds it. */
export const presentAt = (present: Presence | undefined, column: Sql): Presence | undefined =>
  present === undefined ? undefined : { ...present, column };
