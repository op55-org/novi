import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ROOT } from "../src/site.ts";

const { replacePictures } = (await import(
  pathToFileURL(join(ROOT, "scripts/docs/pictures.mjs")).href
)) as {
  replacePictures: (set: {
    made: string;
    names: string[];
    place: string;
    work: string;
    most: number;
  }) => { name: string; bytes: number }[];
};

/** A PNG as far as its first bytes say, with words to tell it by. */
const picture = (words: string) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(words),
  ]);

let folder = "";
const at = (...parts: string[]) => join(folder, ...parts);
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "novi-pictures-"));
  for (const each of ["made", "place", "work"]) mkdirSync(at(each));
  writeFileSync(at("made", "01-chart-guide-light.png"), picture("new chart"));
  writeFileSync(at("made", "02-filter-guide-light.png"), picture("new filter"));
  writeFileSync(at("place", "chart.png"), picture("old chart"));
  writeFileSync(at("place", "gone.png"), picture("of a screen that is gone"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const replace = (names: string[], most = 1000) =>
  replacePictures({ made: at("made"), names, place: at("place"), work: at("work"), most });
const there = () =>
  Object.fromEntries(
    readdirSync(at("place"))
      .sort()
      .map((name) => [name, readFileSync(at("place", name)).subarray(8).toString()]),
  );

it("puts the whole set in the place of the old one", () => {
  expect(replace(["chart", "filter"]).map(({ name }) => name)).toEqual(["chart", "filter"]);
  expect(there()).toEqual({ "chart.png": "new chart", "filter.png": "new filter" });
  expect(readdirSync(at("work"))).toEqual([]);
});

it.each([
  ["one was not made", () => replace(["chart", "sentence"]), /no picture named sentence/],
  [
    "one is not a picture",
    () => {
      writeFileSync(at("made", "02-filter-guide-light.png"), "an error page");
      replace(["chart", "filter"]);
    },
    /is not a picture/,
  ],
  ["they are too large together", () => replace(["chart", "filter"], 20), /more than/],
] as const)("keeps the old set where %s", (_what, work, says) => {
  expect(work).toThrow(says);
  expect(there()).toEqual({
    "chart.png": "old chart",
    "gone.png": "of a screen that is gone",
  });
});
