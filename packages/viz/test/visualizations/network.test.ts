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
import { MOST_LINKS } from "../../src/visualizations/network/implementation.ts";
import { describeVisualization, GONE } from "../conformance.ts";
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

  it("are one without arrows, which names nothing where its rows run both ways", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ben", "Ana", 2],
      ["Ana", "Cleo", 1],
    ]);
    const { drawing } = await chart(result, { arrows: false });
    const { links } = items(drawing);
    expect(links.map(({ rows }) => rows)).toEqual([[0, 1], [2]]);
    expect(onLink(drawing, result, [0, 1])).toEqual([]);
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
    expect((await titles({})).join("\n")).toContain("Messages 8");
    // With no measure, a link is as wide as it has rows.
    expect((await titles({ value: null })).join("\n")).toContain("Rows 3");
    expect(onLink((await chart(result)).drawing, result, [0, 1])).toEqual([
      { column: "from", value: "Ana" },
      { column: "to", value: "Ben" },
    ]);
  });

  it("from a thing to itself are left out and counted, the thing drawn", async () => {
    const result = messages([
      ["Ana", "Ana", 5],
      ["Ben", "Cleo", 2],
    ]);
    const { drawn, drawing } = await chart(result);
    expect(items(drawing).things.sort()).toEqual(["Ana", "Ben", "Cleo"]);
    expect(items(drawing).links).toHaveLength(1);
    expect(noticeTexts(drawn.notices)).toEqual([
      "1 row links something to itself and is not shown.",
    ]);
    expect(onThing(drawing, result, "Ana")).toEqual([{ column: "from", value: "Ana" }]);
  });

  it("past the most drawn are the thinnest, their rows counted", async () => {
    const result = messages(
      Array.from({ length: MOST_LINKS + 3 }, (_, at) => [`A${at % 40}`, `B${at}`, at + 1]),
    );
    const { drawn, drawing } = await chart(result);
    const { links, things } = items(drawing);
    expect(links).toHaveLength(MOST_LINKS);
    // The three thinnest are the first three rows, whose ends nothing else names.
    expect(things).not.toContain("B0");
    expect(things).not.toContain("B2");
    expect(things).toContain("B3");
    expect(noticeTexts(drawn.notices)).toEqual([
      `3 rows are not shown: their links are not among the ${MOST_LINKS} widest.`,
    ]);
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
      "1 row has no To: what it names is drawn with no link.",
      "1 row has no From: what it names is drawn with no link.",
    ]);
  });

  it("stand for what starts from them when clicked, or where nothing does, for what ends there", async () => {
    const result = messages([
      ["Ana", "Ben", 5],
      ["Ben", "Cleo", 2],
      [null, "Dan", 1],
    ]);
    const { drawing } = await chart(result);
    expect(onThing(drawing, result, "Ana")).toEqual([{ column: "from", value: "Ana" }]);
    expect(onThing(drawing, result, "Ben")).toEqual([{ column: "from", value: "Ben" }]);
    expect(onThing(drawing, result, "Cleo")).toEqual([{ column: "to", value: "Cleo" }]);
    expect(onThing(drawing, result, "Dan")).toEqual([{ column: "to", value: "Dan" }]);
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
  it("zooms where it has room, and in a card leaves a finger's drag to the page", async () => {
    const result = fixtures.itemsBetweenShops();
    const at = async (width: number, height: number) => {
      const drawn = await draw("network", result, {}, { ...interactiveContext(), width, height });
      if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
      return drawn.drawing.options.interaction;
    };
    expect(await at(960, 480)).toEqual({ zoom: true });
    expect(await at(640, 320)).toEqual({
      zoom: true,
      bindings: [{ gesture: { type: "drag", pointer: "touch" }, action: { type: "pageScroll" } }],
    });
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
