import { describe, expect, it } from "vitest";
import * as fixtures from "../src/fixtures.ts";
import { chartToSVG, type StoredSettings } from "../src/index.ts";
import { readDrawing } from "./drawn.ts";
import { chartOf, draw, staticContext } from "./helpers.ts";
import { ticksOf } from "./texts.ts";

/**
 * Every chart along an axis of categories names each of them, at its own
 * band, where that has room for a line of text. Herceg lays the names out; an axis of
 * a chart's own (`guides`), or a setting of its labels, takes that over.
 */

const PHONE = { width: 343, height: 260 };
const TWELVE = ["Paid", "Shipped", "Returned", "Pending", "Cancelled", "Refunded"].flatMap(
  (name) => [name, `${name} again`],
);

/** Each name's `rows` rows, with a second name and two amounts. */
const table = (rows: number) =>
  fixtures.makeResult(
    [
      { name: "status", baseType: "string" },
      { name: "team", baseType: "string" },
      { name: "total", baseType: "float", kind: "aggregation", additive: true },
      { name: "count", baseType: "float", kind: "aggregation", additive: true },
    ],
    TWELVE.flatMap((name, at) =>
      Array.from({ length: rows }, (_, row): [string, string, number, number] => [
        name,
        `Team ${row}`,
        48_000 - at * 100 - row,
        at + row + 1,
      ]),
    ),
  );

describe("twelve names on a phone", () => {
  /** Each chart, with what makes it draw the names, and how many rows a name has. */
  const CHARTS: [string, StoredSettings, number][] = [
    ["bar", { x: "status", y: ["total"], series: null }, 1],
    ["row", { x: "status", y: ["total"], series: null }, 1],
    ["waterfall", { x: "status", y: "total" }, 1],
    ["boxplot", { x: "status", y: "total" }, 5],
    ["violin", { x: "status", y: "total" }, 5],
    ["heatmap", { x: "status", y: "team", color: "total" }, 2],
  ];
  it.each(CHARTS)("are all written by a %s", async (type, settings, rows) => {
    const { drawing } = await draw(type, table(rows), settings, { ...staticContext(), ...PHONE });
    const side = type === "row";
    const names = ticksOf(readDrawing(chartToSVG(chartOf(drawing), PHONE)), side)
      .sort((one, other) => (side ? one.y - other.y : one.x - other.x))
      .map(({ text }) => text);
    // Each at its own band, before what a chart adds after them; a long one may be shortened,
    // never left out.
    const cut = (text: string, name: string) =>
      text.endsWith("…") && name.startsWith(text.slice(0, -1));
    const twelve = names.slice(0, TWELVE.length);
    expect(twelve.map((text, at) => (cut(text, TWELVE[at] ?? "") ? TWELVE[at] : text))).toEqual(
      TWELVE,
    );
  });
});
