import { type ResultSet, zonedToEpoch } from "@novi/core";
import type { VisualizationExample } from "../../contracts.ts";
import { makeResult } from "../../fixtures.ts";

/** The work on the sample shop's new site: each piece, its team, its state, and its first and last day of 2026. */
const PIECES: readonly (readonly [
  name: string,
  team: string,
  state: string,
  start: readonly [month: number, day: number],
  end: readonly [month: number, day: number] | null,
])[] = [
  ["Interviews", "Design", "Done", [1, 5], [1, 16]],
  ["Wireframes", "Design", "Done", [1, 14], [1, 30]],
  ["Visual design", "Design", "Done", [2, 2], [2, 27]],
  ["Product data", "Data", "Done", [1, 12], [2, 13]],
  ["Search index", "Data", "Late", [2, 16], [3, 27]],
  ["Catalog", "Web", "Done", [2, 2], [3, 6]],
  ["Basket", "Web", "Done", [2, 23], [3, 13]],
  ["Checkout", "Web", "Under way", [3, 9], [4, 17]],
  ["Accounts", "Web", "Under way", [3, 16], null],
  ["Payments", "Operations", "Late", [2, 9], [4, 3]],
  ["Shipping rates", "Operations", "Done", [3, 2], [3, 20]],
  ["Launch", "Operations", "Planned", [4, 27], [4, 27]],
];

/** The pieces of work, a row each; the one with no last day is still under way. */
export function siteWork(timeZone = "UTC"): ResultSet {
  const day = ([month, date]: readonly [number, number]) =>
    zonedToEpoch({ year: 2026, month, day: date }, timeZone);
  return makeResult(
    [
      { name: "name", displayName: "Name", baseType: "string", kind: "raw" },
      { name: "team", displayName: "Team", baseType: "string", kind: "raw" },
      { name: "state", displayName: "State", baseType: "string", kind: "raw" },
      { name: "starts_on", displayName: "Starts on", baseType: "date", kind: "raw" },
      { name: "ends_on", displayName: "Ends on", baseType: "date", kind: "raw" },
    ],
    PIECES.map(([name, team, state, start, end]) => [
      name,
      team,
      state,
      day(start),
      end === null ? null : day(end),
    ]),
    { timeZone },
  );
}

/** The timeline's example: the work on the new site, by team. */
export function example(): VisualizationExample {
  return { title: "Work on the new site", result: siteWork() };
}
