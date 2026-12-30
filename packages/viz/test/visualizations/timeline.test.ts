import { type ResultSet, zonedToEpoch } from "@novi/core";
import { estimateText } from "herceg";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  chartToSVG,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
  type VizContext,
} from "../../src/index.ts";
import { timeline } from "../../src/visualizations/timeline/definition.ts";
import { siteWork } from "../../src/visualizations/timeline/example.ts";
import { type Bar, placeBars } from "../../src/visualizations/timeline/lanes.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { type Box, type DrawingRead, headedBars, readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, itemClick, registry, render, staticContext } from "../helpers.ts";
import { asSegments } from "../spans.ts";

describeVisualization(timeline, {
  fits: siteWork,
  misfits: { result: fixtures.revenueByMonth, reason: /two times/ },
  stored: { start: "starts_on", end: "ends_on", lane: "team", color: "state", label: "name" },
  resolvesTo: { start: "starts_on", end: "ends_on", lane: "team", color: "state", label: "name" },
  gone: { end: GONE },
});

const NEW_YORK = "America/New_York";

const name = (own: string, displayName: string) =>
  ({ name: own, displayName, baseType: "string", kind: "raw" }) as const;
const at = (own: string, displayName: string, more: Partial<fixtures.ColumnSpec> = {}) =>
  ({ name: own, displayName, baseType: "datetime", kind: "raw", ...more }) as const;
const TASK = name("task", "Task");
const TEAM = name("team", "Team");
const STARTED = at("started_at", "Started at");
const ENDED = at("ended_at", "Ended at");

/** Noon of a day of January 2026. */
const noon = (day: number) => Date.UTC(2026, 0, day, 12);

/** Tasks of teams: a name, a team, and the days they start and end at noon. */
const tasks = (rows: readonly (readonly [string, string | null, number | null, number | null])[]) =>
  fixtures.makeResult(
    [TASK, TEAM, STARTED, ENDED],
    rows.map(([task, team, from, to]) => [
      task,
      team,
      from === null ? null : noon(from),
      to === null ? null : noon(to),
    ]),
  );

interface Seen {
  drawing: ChartDrawing;
  notices: string[];
  read: DrawingRead;
  /** Each bar's box, by the name of its task (else its lane), as its tooltip names it. */
  bars: Map<string, Box>;
}

/** A timeline drawn and read back. */
async function seen(
  result: ResultSet,
  settings: StoredSettings = {},
  context: Partial<VizContext> = {},
): Promise<Seen> {
  const own = { ...staticContext(), ...context };
  const drawn = await draw("timeline", result, settings, own);
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  const { width, height } = own;
  const read = readDrawing(chartToSVG(drawn.drawing, { width, height }));
  const info = drawn.drawing.marks.bars;
  if (info === undefined) throw new Error("no bars");
  const held = info.table.fields();
  const named = ["task", "team", "shift"].find((name) => held.includes(name)) ?? "";
  // Bars are drawn in their rows' order, an open one with a head.
  const ends = info.table.numbers(held.find((name) => /^(end|max)/.test(name)) ?? "");
  const [closed, open] = [read.boxes.values(), headedBars(read).values()];
  const bars = new Map<string, Box>();
  for (let row = 0; row < info.table.length; row++) {
    const box = (Number.isNaN(ends[row]) ? open : closed).next().value;
    if (box !== undefined) bars.set(String(info.table.value(named, row)), box);
  }
  return { drawing: drawn.drawing, notices: noticeTexts(drawn.notices), read, bars };
}

function bar(seen: Seen, task: string): Box {
  const box = seen.bars.get(task);
  if (box === undefined) throw new Error(`no bar of ${task}`);
  return box;
}

/** Where the lines drawn across the plot stand, from the top. */
const between = (read: DrawingRead): number[] => {
  const plot = read.plots[0];
  return read.runs.flatMap(({ points: [from, to] }) =>
    plot && from && to && from[1] === to[1] && from[0] <= plot.x0 && to[0] >= plot.x1
      ? [from[1]]
      : [],
  );
};

const middle = (box: Box) => Math.round((box.y0 + box.y1) / 2);

describe("whether a timeline fits", () => {
  const fit = (result: ResultSet) => timeline.suitability(result.columns, resultStats(result));

  it("is offered for two times and a grouping, first where their names say start and end", () => {
    expect(fit(siteWork())).toMatchObject({ fits: true, score: 0.6 });
    const unnamed = fixtures.makeResult(
      [TASK, at("ordered", "Ordered"), at("shipped", "Shipped")],
      [["A", noon(1), noon(2)]],
    );
    expect(fit(unnamed)).toMatchObject({ fits: true, score: 0.2 });
  });

  it("says what it needs where there is one time, or nothing to put in lanes", () => {
    expect(fit(fixtures.makeResult([TASK, STARTED], [["A", noon(1)]]))).toEqual({
      fits: false,
      reason: "Needs two times: when each row starts and when it ends.",
    });
    expect(fit(fixtures.makeResult([STARTED, ENDED], [[noon(1), noon(2)]]))).toEqual({
      fits: false,
      reason: "Needs a grouping to put the bars in lanes, such as a team or a task.",
    });
  });

  it("is never chosen of itself", () => {
    const work = siteWork();
    expect(registry.automatic(work.columns, resultStats(work))).not.toBe("timeline");
  });
});

describe("the columns a timeline picks", () => {
  const picked = async (result: ResultSet) =>
    (await timeline.load()).resolve(result.columns, resultStats(result), {}).settings;

  it("are the times named as a start and an end, whichever comes first", async () => {
    const result = fixtures.makeResult(
      [TASK, at("closed_at", "Closed"), at("updated_at", "Updated"), at("openedAt", "Opened")],
      [["A", noon(9), noon(5), noon(2)]],
    );
    expect(await picked(result)).toMatchObject({ start: "openedAt", end: "closed_at" });
  });

  it("are the earlier time and the later where no name says", async () => {
    const result = fixtures.makeResult(
      [TASK, at("shipped", "Shipped"), at("ordered", "Ordered")],
      [
        ["A", noon(9), noon(5)],
        ["B", null, noon(2)],
      ],
    );
    expect(await picked(result)).toMatchObject({ start: "ordered", end: "shipped" });
  });

  it("are lanes that rows share, colors of a few values, and names of the rows' own", async () => {
    expect(await picked(siteWork())).toMatchObject({ lane: "team", color: "state", label: "name" });
    // Rows whose lanes name them need no name on their bars.
    const own = tasks([
      ["A", "X", 1, 2],
      ["B", "Y", 2, 3],
    ]);
    expect(await picked(own)).toMatchObject({ lane: "task", color: null, label: null });
  });
});

describe("a timeline's bars", () => {
  it("run from their start to their end along the axis", async () => {
    const drawn = await seen(
      tasks([
        ["A", "X", 1, 11],
        ["B", "Y", 6, 11],
      ]),
      { lane: "team", label: "task" },
    );
    const plot = drawn.read.plots[0];
    if (plot === undefined) throw new Error("no plot");
    const width = plot.x1 - plot.x0;
    expect(bar(drawn, "A").x0).toBeCloseTo(plot.x0, 0);
    expect(bar(drawn, "A").x1).toBeCloseTo(plot.x1, 0);
    expect(bar(drawn, "B").x0).toBeCloseTo(plot.x0 + width / 2, 0);
    expect(drawn.notices).toEqual([]);
  });

  it("share a line where they do not meet, and take lines of their own where they do", async () => {
    const drawn = await seen(
      tasks([
        ["First", "X", 1, 5],
        ["Over it", "X", 3, 8],
        ["After it", "X", 6, 9],
        ["Alone", "Y", 1, 9],
      ]),
      { lane: "team", label: "task" },
    );
    const line = (task: string) => middle(bar(drawn, task));
    expect(line("After it")).toBe(line("First"));
    expect(line("Over it")).toBeGreaterThan(line("First"));
    expect(line("Alone")).toBeGreaterThan(line("Over it"));
    // A line sets the lanes apart, since one of them has two lines.
    expect(between(drawn.read)).toHaveLength(1);
    expect(between(drawn.read)[0]).toBeGreaterThan(bar(drawn, "Over it").y1);
    expect(between(drawn.read)[0]).toBeLessThan(bar(drawn, "Alone").y0);
  });

  it("read as two where one starts as another ends, a pixel between them on one line", async () => {
    const drawn = await seen(
      tasks([
        ["First", "X", 1, 5],
        ["Second", "X", 5, 9],
      ]),
      { lane: "team", label: "task" },
    );
    expect(middle(bar(drawn, "First"))).toBe(middle(bar(drawn, "Second")));
    expect(bar(drawn, "Second").x0 - bar(drawn, "First").x1).toBeCloseTo(1, 0);
  });

  it("are long enough to see and point at where they are one moment", async () => {
    const drawn = await seen(
      tasks([
        ["Long", "X", 1, 30],
        ["Moment", "Y", 9, 9],
      ]),
      { lane: "team", label: "task" },
    );
    expect(bar(drawn, "Moment").x1 - bar(drawn, "Moment").x0).toBeCloseTo(3, 0);
  });

  it("cover the last day where the end is a date, through a clock change", async () => {
    // New York's clocks go forward on March 8, 2026: the day has 23 hours.
    const day = (date: number) => zonedToEpoch({ year: 2026, month: 3, day: date }, NEW_YORK);
    const result = fixtures.makeResult(
      [
        TASK,
        TEAM,
        at("starts_on", "Starts on", { baseType: "date" }),
        at("ends_on", "Ends on", { baseType: "date" }),
      ],
      [
        ["Until the 8th", "X", day(7), day(8)],
        ["From the 9th", "X", day(9), day(9)],
      ],
      { timeZone: NEW_YORK },
    );
    const drawn = await seen(result, { lane: "team", label: "task" }, { timeZone: NEW_YORK });
    // Three days, the second of 23 hours: the first bar takes 47 of 71 hours.
    const plot = drawn.read.plots[0];
    if (plot === undefined) throw new Error("no plot");
    const edge = plot.x0 + ((plot.x1 - plot.x0) * 47) / 71;
    expect(middle(bar(drawn, "Until the 8th"))).toBe(middle(bar(drawn, "From the 9th")));
    expect(bar(drawn, "From the 9th").x0).toBeCloseTo(edge, 0);
    expect(bar(drawn, "From the 9th").x1).toBeCloseTo(plot.x1, 0);
  });
});

describe("what a timeline says", () => {
  it("draws a bar with no end to the axis' end, with a head, and counts it", async () => {
    const drawn = await seen(
      tasks([
        ["Done", "X", 1, 9],
        ["Under way", "Y", 5, null],
      ]),
      { lane: "team", label: "task" },
    );
    expect(drawn.notices).toEqual(["1 row has no Ended at and is drawn as still open."]);
    const plot = drawn.read.plots[0];
    if (plot === undefined) throw new Error("no plot");
    expect(headedBars(drawn.read)).toHaveLength(1);
    expect(bar(drawn, "Under way").x1).toBeCloseTo(plot.x1, 0);
    expect(bar(drawn, "Done").x1).toBeCloseTo(plot.x1, 0);
  });

  describe("of its times, in its text alternative", () => {
    const midnight = Date.UTC(2026, 2, 8);
    const HOUR = 3_600_000;
    const says = async (rows: readonly [string, number, number | null][]) => {
      const result = fixtures.makeResult([TEAM, STARTED, ENDED], rows);
      return readDrawing(render((await draw("timeline", result)).drawing, result)).description;
    };

    it("gives a moment the one time it is, not how far its bar is drawn to be seen", async () => {
      expect(await says([["X", midnight, midnight]])).toBe(
        "Team: 1 range in 1 category, x from Mar 8, 2026, 00:00:00 to Mar 8, 2026, 00:00:00.",
      );
    });

    it("gives two that touch the time they meet at, not the pixel left between them", async () => {
      expect(
        await says([
          ["X", midnight, midnight + HOUR],
          ["X", midnight + HOUR, midnight + 2 * HOUR],
        ]),
      ).toBe(
        "Team: 2 ranges in 1 category, x from Mar 8, 2026, 00:00:00 to Mar 8, 2026, 02:00:00.",
      );
    });

    it("counts an open bar once, and gives it no end it was not told", async () => {
      expect(await says([["X", midnight, null]])).toBe(
        "1 row has no Ended at and is drawn as still open. " +
          "Team: 1 range in 1 category, x from Mar 8, 2026, 00:00:00 to Mar 8, 2026, 00:00:00.",
      );
    });

    it("gives an end that is a date as that date, not the midnight its day is over", async () => {
      const result = fixtures.makeResult(
        [
          TEAM,
          at("starts_on", "Starts on", { baseType: "date" }),
          at("ends_on", "Ends on", { baseType: "date" }),
        ],
        [["X", midnight, Date.UTC(2026, 2, 10)]],
      );
      const { description } = readDrawing(render((await draw("timeline", result)).drawing, result));
      expect(description).toMatch(/x from Mar 8, 2026(, 00:00)? to Mar 10, 2026(, 00:00)?\.$/);
    });
  });

  it("counts a row that ends before it starts, and one with no start", async () => {
    const drawn = await seen(
      tasks([
        ["Good", "X", 1, 9],
        ["Backwards", "X", 9, 1],
        ["Never begun", "Y", null, 4],
      ]),
      { lane: "team", label: "task" },
    );
    expect(drawn.bars.size).toBe(1);
    expect([...drawn.notices].sort()).toEqual([
      "1 row ends before it starts and is not shown.",
      "1 row has no Started at and is not shown.",
    ]);
  });

  it("draws the first lanes where there is no room for all, counts the rest, and has room at a larger size", async () => {
    const result = tasks(
      Array.from({ length: 60 }, (_, index) => [`Task ${index + 1}`, null, index + 1, index + 3]),
    );
    const small = await seen(result, { lane: "task" }, { width: 240, height: 160 });
    const drawn = small.bars.size;
    expect(drawn).toBeGreaterThan(10);
    expect(drawn).toBeLessThan(60);
    expect(small.notices).toEqual([`${60 - drawn} rows are not shown, for want of room.`]);
    expect(small.bars.has("Task 1")).toBe(true);
    expect((await seen(result, { lane: "task" }, { width: 960, height: 540 })).notices).toEqual([]);
  });

  it("puts rows with no lane's name in a lane of their own, the last", async () => {
    const drawn = await seen(
      tasks([
        ["Whose", null, 2, 4],
        ["Theirs", "X", 1, 3],
      ]),
      { lane: "team", label: "task" },
    );
    expect(middle(bar(drawn, "Whose"))).toBeGreaterThan(middle(bar(drawn, "Theirs")));
    expect(drawn.read.labels.map((label) => label.text)).toContain("(empty)");
  });
});

describe("the names of a timeline's lanes", () => {
  const lanes = (read: DrawingRead) => {
    const plot = read.plots[0];
    if (plot === undefined) throw new Error("no plot");
    return read.labels.filter((label) => label.x < plot.x0 && label.y > plot.y0);
  };

  it("are written whole where they have room, the widest among them, on a small card too", async () => {
    const { read } = await seen(siteWork(), {}, { width: 240, height: 160 });
    const written = lanes(read);
    expect(written.map((label) => label.text)).toEqual(["Design", "Data", "Web", "Operations"]);
    // Each ends at its x: none starts before the drawing does.
    for (const { x, text } of written) {
      expect(x - estimateText(text, "12px sans-serif"), text).toBeGreaterThanOrEqual(0);
    }
  });

  it("are shortened where they are longer than their room, and still tell their lanes apart", async () => {
    const result = tasks([
      ["A", "A team with a name of many words, the first", 1, 5],
      ["B", "A team with a name of many words, the second", 2, 6],
    ]);
    const { read } = await seen(result, { lane: "team", label: "task" });
    const written = lanes(read).map((label) => label.text);
    expect(written).toEqual([
      expect.stringMatching(/^A team with .*….* first$/),
      expect.stringMatching(/^A team with .*….* second$/),
    ]);
  });

  it("are numbers as their column writes them", async () => {
    const result = fixtures.makeResult(
      [
        { name: "shift", displayName: "Shift", baseType: "integer", kind: "breakout" },
        STARTED,
        ENDED,
      ],
      [
        [2000, noon(2), noon(6)],
        [1000, noon(1), noon(4)],
        [null, noon(3), noon(5)],
      ],
    );
    const { read } = await seen(result);
    expect(lanes(read).map((label) => label.text)).toEqual(["2000", "1000", "(empty)"]);
  });
});

describe("lanes that read alike", () => {
  it("are lanes of their own: none, the text (empty), and the text null", async () => {
    const drawn = await seen(
      tasks([
        ["None", null, 1, 9],
        ["Text", "(empty)", 1, 9],
        ["Null", "null", 1, 9],
      ]),
      { lane: "team", label: "task" },
    );
    const lines = ["Text", "Null", "None"].map((task) => middle(bar(drawn, task)));
    expect(new Set(lines).size).toBe(3);
    // The empty group's lane is the last.
    expect([...lines].sort((a, b) => a - b)).toEqual(lines);
    const written = drawn.read.labels.map((label) => label.text);
    expect(written.filter((text) => text === "(empty)")).toHaveLength(2);
    expect(written.filter((text) => text === "null")).toHaveLength(1);
  });
});

describe("the names on a timeline's bars", () => {
  it("are written on the bars they fit, and left to the tooltip on the others", async () => {
    const result = tasks([
      ["Long enough", "X", 1, 25],
      ["A name longer than its bar", "Y", 1, 3],
    ]);
    const { drawing, read } = await seen(result, { lane: "team", label: "task" });
    expect(read.texts).toContain("Long enough");
    expect(read.texts).not.toContain("A name longer than its bar");
    // Its tooltip, as Herceg words it on a segment of the same fields.
    const { options } = drawing;
    const told = { ...drawing, options: { ...options, marks: options.marks.map(asSegments) } };
    expect(render(told, result)).toContain("A name longer than its bar, Started at");
  });
});

describe("a click on a timeline's bar", () => {
  it("stands for its row: its groupings and its times", async () => {
    const result = tasks([
      ["A", "X", 1, 5],
      ["B", "Y", 3, 8],
    ]);
    const { drawing } = await seen(result, { lane: "team", label: "task" });
    const info = drawing.marks.bars;
    if (info === undefined) throw new Error("no bars");
    const click = itemClick(info.table, { markId: "bars", row: 1, groups: [] });
    const values = clickedValues(click, { result, drawing });
    expect(values).toContainEqual({ column: "task", value: "B" });
    expect(values).toContainEqual({ column: "team", value: "Y" });
    expect(values).toContainEqual({ column: "started_at", value: noon(3) });
  });

  it("names the start where the times are the first and the last of a group", async () => {
    const measure = { kind: "aggregation", role: "measure" } as const;
    const result = fixtures.makeResult(
      [TEAM, at("min_at", "Min of At", measure), at("max_at", "Max of At", measure)],
      [
        ["X", noon(1), noon(5)],
        ["Y", noon(2), noon(9)],
      ],
    );
    const { drawing } = await seen(result);
    const info = drawing.marks.bars;
    if (info === undefined) throw new Error("no bars");
    const click = itemClick(info.table, { markId: "bars", row: 1, groups: [] });
    expect(clickedValues(click, { result, drawing })).toEqual([
      { column: "team", value: "Y" },
      { column: "min_at", value: noon(2) },
    ]);
    const { implementation } = await import("../../src/visualizations/timeline/implementation.ts");
    expect(faultsOf(implementation, "timeline", result, {})).toEqual([]);
  });
});

describe("placeBars", () => {
  /** Bars of `[lane, from, to]`, in rows of their order. */
  const bars = (...own: [number, number, number][]): Bar[] =>
    own.map(([lane, from, to], row) => ({ row, lane, from, to }));
  const lines = (placed: ReturnType<typeof placeBars>) =>
    placed.placed.map(({ bar, line }) => [bar.row, bar.lane, line]);

  it("puts each bar on the first line of its lane free when it starts", () => {
    const placed = placeBars(bars([0, 0, 4], [0, 2, 6], [0, 4, 5], [0, 5, 9]), 10);
    expect(lines(placed)).toEqual([
      [0, 0, 0],
      [1, 0, 1],
      [2, 0, 0],
      [3, 0, 0],
    ]);
    expect(placed.lines).toEqual([{ lane: 0, count: 2 }]);
    expect(placed.left).toEqual([]);
  });

  it("takes the bars by when they start, whatever order their rows are in", () => {
    const placed = placeBars(bars([0, 5, 9], [0, 0, 5]), 10);
    expect(lines(placed)).toEqual([
      [0, 0, 0],
      [1, 0, 0],
    ]);
  });

  it("gives every lane a line before any a second, and the spare ones in turn", () => {
    // Lane 0 wants three lines, lane 1 one, lane 2 two; there are five.
    const all = bars([0, 0, 9], [0, 1, 9], [0, 2, 9], [1, 0, 9], [2, 0, 9], [2, 1, 9]);
    const placed = placeBars(all, 5);
    expect(placed.lines).toEqual([
      { lane: 0, count: 2 },
      { lane: 1, count: 1 },
      { lane: 2, count: 2 },
    ]);
    expect(placed.left.map((bar) => bar.row)).toEqual([2]);
  });

  it("draws the first lanes where there are more than lines", () => {
    const placed = placeBars(bars([0, 0, 1], [1, 0, 1], [2, 0, 1]), 2);
    expect(placed.lines.map(({ lane }) => lane)).toEqual([0, 1]);
    expect(placed.left.map((bar) => bar.lane)).toEqual([2]);
  });

  it("places no bars as none", () => {
    expect(placeBars([], 4)).toEqual({ placed: [], lines: [], left: [] });
  });
});
