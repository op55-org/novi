import type { ResultSet } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
} from "../../src/index.ts";
import { network } from "../../src/visualizations/network/definition.ts";
import { MOST_LINKS, MOST_THINGS } from "../../src/visualizations/network/implementation.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { readDrawing } from "../drawn.ts";
import { draw, interactiveContext, itemClick, registry } from "../helpers.ts";
import { reported } from "../omissions.ts";

describeVisualization(network, {
  fits: fixtures.itemsBetweenShops,
  misfits: { result: fixtures.revenueByCategory, reason: /two groupings of names/ },
  stored: { source: "to_shop", target: "from_shop", arrows: false, layout: "circle" },
  resolvesTo: {
    source: "to_shop",
    target: "from_shop",
    value: "sum_items",
    arrows: false,
    layout: "circle",
  },
  gone: { source: GONE },
});

type Name = string | null;

/** So many links, each of its own two of a few things, and of `amount` rows. */
const many = <T>(count: number, amount: T): [string, string, T][] =>
  Array.from({ length: count }, (_, at) => [
    `From ${at % 12}`,
    `To ${Math.floor(at / 12)}`,
    amount,
  ]);

/** Messages between people. */
const messages = (rows: readonly (readonly [Name, Name, number | null])[]): ResultSet =>
  fixtures.makeResult(
    [
      { name: "from", displayName: "From", baseType: "string" },
      { name: "to", displayName: "To", baseType: "string" },
      {
        name: "count",
        displayName: "Messages",
        baseType: "integer",
        kind: "aggregation",
        additive: true,
      },
    ],
    rows,
  );

async function chart(result: ResultSet, settings: StoredSettings = {}) {
  const drawn = await draw("network", result, settings);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  return { drawn, drawing: drawn.drawing };
}

/** The items a network drew, by what their keys name: a thing, or the two ends of a link. */
function items(drawing: ChartDrawing) {
  const { listed } = reported(drawing, { width: 640, height: 360 });
  if (listed === undefined) throw new Error("nothing listed");
  const named = listed.items.map((item) => ({
    names: (JSON.parse(item.key ?? "[]") as string[]).slice(1),
    rows: [...item.rows],
  }));
  return {
    things: named.filter(({ names }) => names.length === 1).map(({ names }) => names[0]),
    links: named.filter(({ names }) => names.length === 2),
  };
}

/** A click on a thing: its row of the table of things. */
function onThing(drawing: ChartDrawing, result: ResultSet, name: string) {
  const mark = drawing.options.marks[0] as unknown as {
    nodes: { length: number; value(field: string, row: number): unknown };
    spec: { node: string };
  };
  const { nodes, spec } = mark;
  const field = spec.node;
  const row = Array.from({ length: nodes.length }, (_, at) => at).find(
    (at) => nodes.value(field, at) === name,
  );
  if (row === undefined) throw new Error(`no ${name}`);
  const target = {
    kind: "item",
    markId: "network",
    item: JSON.stringify(["network", name]),
    provenance: { groups: [], condition: null },
    rows: () => ({ table: nodes, positions: Uint32Array.of(row) }),
  };
  return clickedValues({ target }, { result, drawing });
}

/** What a click says of a number of several rows: the links it is of, by their ends. */
const countOf = (links: readonly [string, string][], whole?: true) => ({
  column: "count",
  of: links.map(([from, to]) => [
    { column: "from", value: from },
    { column: "to", value: to },
  ]),
  ...(whole ? { whole } : {}),
});

/** A click on a link of these rows. */
function onLink(drawing: ChartDrawing, result: ResultSet, positions: number[]) {
  const info = drawing.marks.network;
  if (info === undefined) throw new Error("no network");
  return clickedValues(itemClick(info.table, { markId: "network", groups: [], positions }), {
    result,
    drawing,
  });
}

describe("a network's links", () => {
  it("both ways between two things are two, each clicked as its own", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ben", "Ana", 2],
    ]);
    const { drawing } = await chart(result);
    const { things, links } = items(drawing);
    expect(things.sort()).toEqual(["Ana", "Ben"]);
    expect(links).toEqual([
      { names: ["Ana", "Ben"], rows: [0] },
      { names: ["Ben", "Ana"], rows: [1] },
    ]);
    expect(onLink(drawing, result, [1])).toEqual([
      { column: "from", value: "Ben" },
      { column: "to", value: "Ana" },
      { column: "count", value: 2 },
    ]);
  });

  it("are one without arrows, which says the groups of both ways", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ben", "Ana", 2],
      ["Ana", "Cleo", 1],
    ]);
    const { drawing } = await chart(result, { arrows: false });
    const { links } = items(drawing);
    expect(links.map(({ rows }) => rows)).toEqual([[0, 1], [2]]);
    expect(onLink(drawing, result, [0, 1])).toEqual([
      countOf([
        ["Ana", "Ben"],
        ["Ben", "Ana"],
      ]),
    ]);
    // Counting rows, it has no number to say them by, and no end the two share.
    const rows = await chart(result, { arrows: false, value: null });
    expect(onLink(rows.drawing, result, [0, 1])).toEqual([]);
    expect(onLink(drawing, result, [2])).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Cleo" },
      { column: "count", value: 1 },
    ]);
  });

  it("add up the rows between two things, or count them", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ana", "Ben", 2],
      ["Ana", "Cleo", 1],
    ]);
    const titles = async (settings: StoredSettings) =>
      reported((await chart(result, settings)).drawing, { width: 640, height: 360 }).titles ?? [];
    expect((await titles({})).join("\n")).toContain("Ana: 8");
    // With no measure, a link is as wide as it has rows.
    expect((await titles({ value: null })).join("\n")).toContain("Ana: 3");
    expect(onLink((await chart(result)).drawing, result, [0, 1])).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Ben" },
      countOf([["Ana", "Ben"]], true),
    ]);
  });

  it("from a thing to itself are links as others are, each counted once in what the thing adds up to", async () => {
    const result = messages([
      ["Ana", "Ana", 5],
      ["Ana", "Ben", 2],
    ]);
    const { drawn, drawing } = await chart(result);
    expect(noticeTexts(drawn.notices)).toEqual([]);
    expect(items(drawing).links).toEqual(
      expect.arrayContaining([
        { names: ["Ana", "Ana"], rows: [0] },
        { names: ["Ana", "Ben"], rows: [1] },
      ]),
    );
    // Of links both ways, a thing says what each way adds up to: its own to itself is in and out.
    const { titles = [] } = reported(drawing, { width: 640, height: 360 });
    expect(titles.join("\n")).toContain("Ana: 7 (5 in, 7 out)");
    expect(onLink(drawing, result, [0])).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Ana" },
      { column: "count", value: 5 },
    ]);
    // Every row that starts at Ana, whichever it goes to.
    const rows = await chart(result, { value: null });
    expect(onThing(rows.drawing, result, "Ana")).toEqual([{ column: "from", value: "Ana" }]);
  });

  it("past the most drawn are the thinnest, their rows counted", async () => {
    const result = messages([
      ["Ana", "Ben", 1],
      ["Ana", "Cleo", 2],
      ["Ana", "Dora", 3],
      ...many(MOST_LINKS, 4),
    ]);
    const { drawn, drawing } = await chart(result);
    const { links, things } = items(drawing);
    expect(links).toHaveLength(MOST_LINKS);
    // The three thinnest are the first three rows, whose ends nothing else names.
    expect(things).not.toContain("Ana");
    expect(things).not.toContain("Dora");
    expect(things).toContain("From 0");
    expect(noticeTexts(drawn.notices)).toEqual([
      `3 rows are not shown: their links are not among the ${MOST_LINKS} widest.`,
    ]);
  });

  it("are no more than there is room for the things of, linked or not", async () => {
    const apart = messages(
      Array.from({ length: MOST_LINKS - 1 }, (_, at) => [`A${at}`, `B${at}`, at + 1]),
    );
    const pairs = await chart(apart);
    const { links, things } = items(pairs.drawing);
    expect(things).toHaveLength(MOST_THINGS);
    expect(links).toHaveLength(MOST_THINGS / 2);
    expect(things).toContain(`A${MOST_LINKS - 2}`);
    const left = MOST_LINKS - 1 - MOST_THINGS / 2;
    expect(noticeTexts(pairs.drawn.notices)).toEqual([
      `${left} rows are not shown: their links are not among the ${MOST_THINGS / 2} widest.`,
    ]);
    // Things with no link come after those with one, in what room is left.
    const alone = Array.from({ length: 2 * MOST_THINGS }, (_, at): [string, null, number] => [
      `C${at}`,
      null,
      5,
    ]);
    const mixed = await chart(messages([...alone, ["Ana", "Ben", 1]]));
    expect(items(mixed.drawing).things).toHaveLength(MOST_THINGS);
    expect(items(mixed.drawing).things).toContain("Ben");
    expect(noticeTexts(mixed.drawn.notices)).toEqual([
      `${MOST_THINGS + 2} rows are not shown, for want of room.`,
      `${MOST_THINGS - 2} rows have no To and add no link.`,
    ]);
  });

  it("are ordered by their rows' digits, where doubles add up to the same", async () => {
    const wide = many(MOST_LINKS - 1, "9007199254741100");
    const result = fixtures.makeResult(
      [
        { name: "from", displayName: "From", baseType: "string" },
        { name: "to", displayName: "To", baseType: "string" },
        {
          name: "count",
          displayName: "Messages",
          baseType: "integer",
          kind: "aggregation",
          additive: true,
          encoding: "string",
        },
      ],
      // Ben has 2^53; Cleo, one more, in two rows.
      [
        ["Ana", "Ben", "9007199254740992"],
        ["Ana", "Cleo", "9007199254740992"],
        ["Ana", "Cleo", "1"],
        ...wide,
      ],
    );
    const { things } = items((await chart(result)).drawing);
    expect(things).toContain("Cleo");
    expect(things).not.toContain("Ben");
  });

  it("both ways without arrows are said near where doubles add up otherwise, and by their digits beside", async () => {
    const result = messages([
      ["Ana", "Ben", 2 ** 53 - 1],
      ["Ben", "Ana", 2],
    ]);
    const { drawn, drawing } = await chart(result, { arrows: false });
    expect(noticeTexts(drawn.notices).join(" ")).toContain("Ana — Ben 9,007,199,254,740,993");
    const { titles = [] } = reported(drawing, { width: 640, height: 360 });
    expect(titles.filter((title) => title.includes("—")).join("\n")).toContain("≈");
    // What a thing adds up to is Novi's own words, and exact.
    expect(titles.join("\n")).toContain("Ana: 9,007,199,254,740,993");
  });

  it("that add up past every double are left out once, before the widest are chosen, and what is drawn is said in digits", async () => {
    const huge = 10 ** 308;
    const result = messages([
      ["Ana", "Ana", huge],
      ["Ana", "Ana", huge],
      ["Ben", "Cleo", huge],
      ["Ben", "Dan", huge],
      // As many as are drawn beside those two.
      ...many(MOST_LINKS - 2, 1),
    ]);
    const { drawn, drawing } = await chart(result);
    const notices = noticeTexts(drawn.notices);
    expect(notices[0]).toBe("2 rows have a Messages too large to draw and are not shown.");
    expect(notices.join()).not.toContain("widest");
    const { things, links } = items(drawing);
    expect(links).toHaveLength(MOST_LINKS);
    expect(things).not.toContain("Ana");
    const { svg, titles = [] } = reported(drawing, { width: 640, height: 360 });
    const { description } = readDrawing(svg);
    expect(description).not.toContain("Not drawn");
    expect(titles.join("\n")).toMatch(/^Ben: 2\d\d(,\d{3}){102}$/m);
    expect(titles.join("\n")).not.toMatch(/Infinity|∞/);
  });

  it("need a width above zero", async () => {
    const { drawn } = await chart(
      messages([
        ["Ana", "Ben", 5],
        ["Ana", "Cleo", 0],
        ["Ana", "Dan", null],
      ]),
    );
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has a Messages of zero or less and is not shown.",
      "1 row has no Messages and is not shown.",
    ]);
  });
});

describe("a network's things", () => {
  it("have one name everywhere, though one of the groupings writes them otherwise", async () => {
    const result = messages([["A", "A", 2 ** 60]]);
    const { drawn, drawing } = await chart(result, {
      columns: { from: { display: { mappings: [{ value: "A", text: "Ana" }] } } },
    });
    const { svg, titles = [] } = reported(drawing, { width: 640, height: 360 });
    const { description } = readDrawing(svg);
    expect(noticeTexts(drawn.notices).join()).toContain("Ana → Ana 1,152,921,504,606,846,976");
    expect(description).toContain("Strongest link: Ana → Ana");
    expect(titles.map((title) => title.split("\n").at(-1)?.split(":")[0]).sort()).toEqual([
      "Ana",
      "Ana → Ana",
    ]);
  });

  it("with a link of their own are not said to be without, where another row names no other end", async () => {
    const { drawn } = await chart(
      messages([
        ["Ana", "Ana", 1],
        ["Ana", null, 1],
      ]),
    );
    expect(noticeTexts(drawn.notices)).toEqual(["1 row has no To and adds no link."]);
  });

  it("that a row links to nothing are drawn alone, and said; never tied to an empty one", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Cleo", null, 2],
      [null, "Dan", 4],
      [null, null, 1],
    ]);
    const { drawn, drawing } = await chart(result);
    const { things, links } = items(drawing);
    expect(things.sort()).toEqual(["Ana", "Ben", "Cleo", "Dan"]);
    expect(links).toHaveLength(1);
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row has no From and is not shown.",
      "1 row has no To and adds no link.",
      "1 row has no From and adds no link.",
    ]);
  });

  it("are clicked for the rows their number counts: those of their links, whichever end they are at", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ana", "Cleo", 2],
      ["Eve", "Cleo", 3],
      [null, "Dan", 1],
    ]);
    const { drawing } = await chart(result);
    const fromAna = countOf(
      [
        ["Ana", "Ben"],
        ["Ana", "Cleo"],
      ],
      true,
    );
    const toCleo = countOf(
      [
        ["Ana", "Cleo"],
        ["Eve", "Cleo"],
      ],
      true,
    );
    expect(onThing(drawing, result, "Ana")).toEqual([{ column: "from", value: "Ana" }, fromAna]);
    expect(onThing(drawing, result, "Cleo")).toEqual([{ column: "to", value: "Cleo" }, toCleo]);
    // Counting rows, they have no number to say groups by, and the end says them.
    const rows = await chart(result, { value: null });
    expect(onThing(rows.drawing, result, "Ana")).toEqual([{ column: "from", value: "Ana" }]);
    // One row: its amount too, whose measure says which rows it is of.
    expect(onThing(drawing, result, "Ben")).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Ben" },
      { column: "count", value: 5 },
    ]);
    expect(onThing(drawing, result, "Dan")).toEqual([
      { column: "from", value: null },
      { column: "to", value: "Dan" },
      { column: "count", value: 1 },
    ]);
  });

  it("with links both ways say the groups of both", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ben", "Cleo", 2],
      ["Ana", "Dan", 1],
    ]);
    const { drawing } = await chart(result);
    expect(onThing(drawing, result, "Ben")).toEqual([
      countOf([
        ["Ana", "Ben"],
        ["Ben", "Cleo"],
      ]),
    ]);
    // Counting rows, they have no number to say them by, and no filter says "either end".
    const rows = await chart(result, { value: null });
    expect(onThing(rows.drawing, result, "Ben")).toEqual([]);
  });

  it("never select a link that is not drawn", async () => {
    // Ben is said to have two rows from Ana; the third, of no width, is none.
    const none = messages([
      ["Ana", "Ben", 1],
      ["Ana", "Ben", 1],
      ["Cleo", "Ben", 0],
    ]);
    const { drawing } = await chart(none);
    expect(onThing(drawing, none, "Ben")).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Ben" },
      countOf([["Ana", "Ben"]], true),
    ]);
    // Ben's one link back is the thinnest of more than are drawn.
    const thin = messages([
      ["Ana", "Ben", 9],
      ["Cleo", "Ben", 9],
      ["Ben", "Ana", 1],
      ...many(MOST_LINKS, 5),
    ]);
    const cut = await chart(thin);
    expect(items(cut.drawing).links).toHaveLength(MOST_LINKS);
    expect(onThing(cut.drawing, thin, "Ben")).toEqual([
      { column: "to", value: "Ben" },
      countOf(
        [
          ["Ana", "Ben"],
          ["Cleo", "Ben"],
        ],
        true,
      ),
    ]);
  });

  it("are two where one is a text and the other a yes or no", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "won", displayName: "Won", baseType: "boolean" },
      ],
      [
        ["true", true],
        ["false", true],
      ],
    );
    const { drawn, drawing } = await chart(result, { source: "team", target: "won" });
    expect(noticeTexts(drawn.notices)).toEqual([]);
    expect(items(drawing).links).toHaveLength(2);
    expect(items(drawing).things).toHaveLength(3);
    const { titles = [] } = reported(drawing, { width: 640, height: 360 });
    expect(titles.join("\n")).toMatch(/true → Yes/);
    expect(onLink(drawing, result, [0])).toEqual([
      { column: "team", value: "true" },
      { column: "won", value: true },
    ]);
  });

  it("are named as the grouping that holds them writes its values", async () => {
    const result = fixtures.makeResult(
      [
        { name: "team", displayName: "Team", baseType: "string" },
        { name: "won", displayName: "Won", baseType: "boolean" },
      ],
      [
        ["Red", true],
        ["Blue", false],
      ],
    );
    const { drawing } = await chart(result, { source: "team", target: "won" });
    const { titles = [] } = reported(drawing, { width: 640, height: 360 });
    const things = titles.filter((title) => !title.includes("→")).join("\n");
    for (const name of ["Red", "Blue", "Yes", "No"]) expect(things).toContain(name);
    expect(things).not.toMatch(/true|false/);
  });

  it("are named wherever a name covers nothing, however many are drawn", async () => {
    const ring = messages(
      Array.from({ length: MOST_THINGS }, (_, at) => [
        `Name ${at}`,
        `Name ${(at + 1) % MOST_THINGS}`,
        1,
      ]),
    );
    const { drawing } = await chart(ring, { layout: "circle" });
    const { svg } = reported(drawing, { width: 1200, height: 1600 });
    // Herceg alone names no more than 50, whatever room there is.
    expect([...svg.matchAll(/>Name \d+</g)].length).toBeGreaterThan(50);
  });

  it("are drawn of rows that name no link at all", async () => {
    const { drawing } = await chart(
      messages([
        ["Ana", null, 1],
        ["Ben", null, 1],
      ]),
    );
    expect(items(drawing)).toEqual({ things: ["Ana", "Ben"], links: [] });
  });
});

describe("a network in the app", () => {
  it("zooms where it has room, and leaves a finger's drag to the page at every size", async () => {
    const result = fixtures.itemsBetweenShops();
    const at = async (width: number, height: number) => {
      const drawn = await draw("network", result, {}, { ...interactiveContext(), width, height });
      if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
      return drawn.drawing.options.interaction;
    };
    for (const [width, height] of [
      [960, 480],
      [640, 320],
    ] as const) {
      expect(await at(width, height)).toEqual({
        zoom: true,
        bindings: [{ gesture: { type: "drag", pointer: "touch" }, action: { type: "pageScroll" } }],
      });
    }
    expect(await at(343, 260)).toBeUndefined();
  });

  it("is offered under a Sankey, and never drawn automatically", () => {
    for (const make of [fixtures.itemsBetweenShops, fixtures.ordersByChannelAndCategory]) {
      const result = make();
      const stats = resultStats(result);
      const score = (id: string) => {
        const suitability = registry.get(id)?.suitability(result.columns, stats);
        return suitability?.fits ? suitability.score : 0;
      };
      expect(score("network")).toBeGreaterThan(0);
      expect(score("network")).toBeLessThan(score("sankey"));
      expect(registry.automatic(result.columns, stats)).not.toBe("network");
    }
  });
});
