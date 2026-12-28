import type { EngineDescriptor } from "./descriptor.ts";

/** Helpers the engines' files share. */

/** A name quoted with double quotes, as standard SQL quotes one. */
export const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** A table's name in `schema` (none where null), quoted with `quoteName`. */
export const qualified = (
  schema: string | null,
  table: string,
  quoteName: (name: string) => string = quote,
): string => (schema === null ? quoteName(table) : `${quoteName(schema)}.${quoteName(table)}`);

/** A schema or database of this test process's own: test files run side by side on one server. */
export const OWN_SCHEMA = `novi_test_${process.pid}`;

/** Types of time that keep both infinities, which no result shows (`keys.blankEnds`). */
export const infinities = (
  types: readonly [type: string, storage: "date" | "local" | "instant"][],
): NonNullable<EngineDescriptor["keys"]["blankEnds"]> =>
  types.map(([type, storage]) => ({
    name: `ends_${type.toLowerCase()}`,
    base: storage === "date" ? "date" : "datetime",
    type,
    storage,
    blanks: ["infinity", "-infinity"],
  }));

/** UUIDs, rows 1 to 4, out of their text's order. */
export const UUIDS = [
  "ffffffff-0000-0000-0000-000000000000",
  "00000000-0000-0000-0000-0000000000ff",
  "0000ffff-0000-0000-0000-000000000000",
  null,
];
/** The first of `UUIDS` in capitals: no value's text, though a UUID type reads it as one. */
export const LOUD_UUID = (UUIDS[0] as string).toUpperCase();
/** IPv4 addresses, rows 1 to 4, whose text's order is not their numbers'. */
export const IPV4 = ["10.0.0.10", "10.0.0.2", "9.0.0.1", null];
/** Labels of an enum declared `z`, `a`, `m`: the type's order is not the text's. */
export const MOODS = ["z", "a", "m", null];

/** Spans of milliseconds since 1970 (`countedTimes`): years 1 to 9999, for engines of four-digit years; */
export const YEARS_1_TO_9999 = [
  Date.parse("0001-01-01T00:00:00.000Z"),
  Date.parse("9999-12-31T23:59:59.999Z"),
] as const;
/** a result's calendar, for engines whose own goes further; */
export const RESULT_CALENDAR = [-8.64e15, 8.64e15] as const;
/** and the same from the first day PostgreSQL and its kin have, 24 November 4714 BC. */
export const SINCE_4714_BC = [-210_866_803_200_000, 8.64e15] as const;
