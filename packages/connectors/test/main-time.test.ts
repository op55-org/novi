import { describe, expect, it } from "vitest";
import { keyParts } from "../src/drivers/clickhouse/keys.ts";
import { timeOfKeys } from "../src/main-time.ts";

/** Which column a table's keys say its rows are in time by, and how ClickHouse writes its keys. */

describe("the time among a table's keys", () => {
  const columns = [
    { name: "site", baseType: "integer" as const },
    { name: "started", baseType: "datetime" as const },
    { name: "ended", baseType: "datetime" as const },
    { name: "day", baseType: "date" as const },
  ];

  it.each([
    { what: "the first of them", keys: [["site", "day", "started"]], time: "day" },
    {
      what: "the partition key's before the sort key's",
      keys: [["day"], ["started"]],
      time: "day",
    },
    { what: "one an expression names", keys: [[["site", "started"]]], time: "started" },
    { what: "not one of two an expression names", keys: [[["ended", "started"]]], time: null },
    {
      what: "the one after an expression that names two",
      keys: [[["ended", "started"], "day"]],
      time: "day",
    },
    { what: "none where no key holds a time", keys: [["site"], []], time: null },
  ])("is $what", ({ keys, time }) => {
    expect(timeOfKeys(columns, ...keys)).toBe(time);
  });
});

describe("ClickHouse's keys", () => {
  const names = new Set(["site", "at", "day", "day_utc", "visits.at", "odd, day", "back`tick"]);

  it.each<[string, string[][]]>([
    ["", [[]]],
    ["tuple()", [[]]],
    ["site, at", [["site"], ["at"]]],
    // Whole names: `day` is not found in `day_utc`, whose place in the key is its own.
    ["day_utc, day", [["day_utc"], ["day"]]],
    ["(toYYYYMM(day_utc), day)", [["day_utc"], ["day"]]],
    ["tuple(at)", [["at"]]],
    ["(site + 1) * 2, (at)", [["site"], ["at"]]],
    ["dateDiff('day', day, at), site", [["day", "at"], ["site"]]],
    ["visits.at, `odd, day`, `back\\`tick`", [["visits.at"], ["odd, day"], ["back`tick"]]],
    ["at DESC, 'it''s, day', 1e5", [["at"], [], []]],
    // A function by the name of a column.
    ["day(at)", [["at"]]],
  ])("are read from %j", (expression, parts) => {
    expect(keyParts(expression, names)).toEqual(parts);
  });
});
