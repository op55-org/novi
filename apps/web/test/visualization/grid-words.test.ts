import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { GridMessages } from "herceg/grid/remote";
import { describe, expect, it } from "vitest";
import {
  gridMessages,
  readingLine,
} from "../../src/features/visualization/drawing/readingWords.ts";

/**
 * Every table Novi draws takes Novi's words for what Herceg's grid writes
 * itself (`gridMessages`): every one of them, so none is said in Herceg's
 * English, and a failure once, in Novi's sentence.
 */

/** The keys of Herceg's `GridMessages`, read from the declaration Novi is built against. */
function hercegKeys(): string[] {
  const require = createRequire(import.meta.url);
  const remote = require.resolve("herceg/grid/remote");
  const declared = readFileSync(join(dirname(remote), "grid", "messages.d.ts"), "utf8");
  const body = declared.slice(declared.indexOf("export interface GridMessages"));
  // The interface's own members; the parts its functions take are indented further.
  return [...body.matchAll(/^ {4}readonly (\w+)\?:/gm)].map((match) => match[1] ?? "");
}

it("says when a table was opened, and when the oldest of it was computed where it was kept", () => {
  const when = (oldest: string | null, asOf?: string) => {
    const startedAt = "2026-03-02T17:41:20.000Z";
    const reading = { token: "", startedAt, estimate: null, maxSkip: 0, ...(asOf ? { asOf } : {}) };
    return readingLine({ reading, oldest, total: null, estimate: null }, "UTC").when;
  };
  expect(when(null)).toMatch(/^Opened \S.*5:41\sPM$/);
  // Kept is kept, in the same minute too, or an hour before where the clocks went back between.
  expect(when("2026-03-02T17:41:05.000Z")).toMatch(/^From the cache, computed .*5:41\sPM$/);
  expect(when("2026-03-02T17:37:00.000Z")).toMatch(/^From the cache, computed .*5:37\sPM$/);
  // Of a copy, its age is the copy's, whenever the answer was computed.
  expect(when("2026-03-02T17:37:00.000Z", "2026-03-02T09:00:00.000Z")).toMatch(
    /^Data as of .*9:00\sAM$/,
  );
});

describe("the words of Novi's grids", () => {
  it("sets every word Herceg's grids write", () => {
    const keys = hercegKeys();
    // Herceg's declaration names some fifty words; fewer means it was not read as written.
    expect(keys.length).toBeGreaterThan(40);
    const words: Required<GridMessages> = gridMessages();
    for (const key of keys) expect(words[key as keyof GridMessages], key).toBeDefined();
    expect(Object.keys(words).sort()).toEqual([...keys].sort());
  });

  it("says a failure once, in Novi's sentence, and a row that was not read in one word", () => {
    const busy = "You already have 4 queries running.";
    const words = gridMessages();
    const sentence = `Some rows could not be read. ${busy}`;
    expect(words.someRowsFailed(busy)).toBe(sentence);
    expect(words.someCellsFailed(busy)).toBe(`Some cells could not be read. ${busy}`);
    expect(words.queryRefused(busy)).toBe(sentence);
    expect(words.totalsFailed(busy)).toBe(`The totals could not be read. ${busy}`);
    expect(words.someRowsFailed("")).toBe("Some rows could not be read.");
    expect(words.rowsChanged).toBe("These rows are out of date.");
    for (const word of [words.rowsFailed, words.notLoaded]) expect(word).toMatch(/^\p{L}+$/u);
    expect([words.tryAgain, words.refresh]).toEqual(["Retry", "Refresh"]);
  });

  it("says the table's own estimate of its rows where the grid is given fewer", () => {
    // The grid stands for the rows a jump reaches; the table holds about 1.2 billion.
    const words = gridMessages({ estimate: () => 1.2e9 });
    expect(words.estimate({ count: 102_400, of: "rows" })).toBe("About 1.2 billion rows");
    expect(words.estimate({ count: 40, of: "groups" })).toBe("About 40 groups");
    // A jump's reach alone says nothing about how many rows the table holds.
    expect(gridMessages({ estimate: () => null }).estimate({ count: 300, of: "rows" })).toBe("");
  });

  it("counts as a person reads a count", () => {
    const words = gridMessages();
    expect(words.estimate({ count: 312_456, of: "rows" })).toBe("About 310 thousand rows");
    expect(words.estimate({ count: 1_200, of: "groups" })).toBe("About 1.2 thousand groups");
    expect([
      words.selected(0),
      words.selected(1),
      words.selected(12),
      words.selected(null),
    ]).toEqual([
      "No rows selected",
      "1 row selected",
      "12 rows selected",
      "Matching rows selected",
    ]);
    expect([words.copiedRows(1), words.copiedRows(2_000)]).toEqual([
      "Copied 1 row",
      "Copied 2,000 rows",
    ]);
    expect(words.sparkline({ count: 1, low: "3.1", high: "3.1", last: "3.1" })).toBe(
      "1 value, 3.1",
    );
    expect(words.sparkline({ count: 40, low: "3.1", high: "9.4", last: "7.2" })).toBe(
      "40 values, 3.1 to 9.4, last 7.2",
    );
    expect(
      words.sorted([
        { column: "Region", order: "ascending" },
        { column: "Sales", order: "descending" },
      ]),
    ).toBe("Sorted by Region, ascending, then Sales, descending");
    expect(words.sorted([])).toBe("Not sorted");
  });

  it("tells the keyboard what each kind of grid does", () => {
    const { instructions } = gridMessages();
    const local = instructions({ kind: "grid", grouped: false, copy: true });
    const remote = instructions({ kind: "remote", grouped: true, copy: true });
    expect(local).not.toMatch(/as they come into view/);
    for (const words of [local, remote])
      expect(words).toContain("Control C copies the selected rows");
    for (const kind of ["pivot", "remote pivot"] as const)
      expect(instructions({ kind, grouped: false, copy: true })).toContain(
        "Control C copies the focused cell.",
      );
    expect(remote).toMatch(/^Rows are read as they come into view\./);
    expect(remote).toMatch(/Rows are grouped\./);
    expect(instructions({ kind: "pivot", grouped: false, copy: false })).not.toMatch(/Control C/);
  });
});
