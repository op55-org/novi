import { bucketEnd, type ResultSet, type WeekStart, zonedToEpoch } from "@novi/core";
import { describe, expect, it } from "vitest";
import * as fixtures from "../../src/fixtures.ts";
import {
  type ChartDrawing,
  clickedValues,
  noticeTexts,
  resultStats,
  type StoredSettings,
  type VizContext,
} from "../../src/index.ts";
import { calendar } from "../../src/visualizations/calendar/definition.ts";
import { ordersByDay } from "../../src/visualizations/calendar/example.ts";
import { specOf } from "../accounting.ts";
import { describeVisualization, GONE } from "../conformance.ts";
import { type Box, readDrawing } from "../drawn.ts";
import { faultsOf } from "../every.ts";
import { draw, itemClick, registry, render, staticContext } from "../helpers.ts";

describeVisualization(calendar, {
  fits: ordersByDay,
  misfits: { result: fixtures.revenueByMonth, reason: /grouped by the day/ },
  stored: { date: "created_at_day", color: "count", layout: "months", colorScale: "log" },
  resolvesTo: { date: "created_at_day", color: "count", layout: "months", colorScale: "log" },
  gone: { date: GONE },
});

const NEW_YORK = "America/New_York";

const time = (unit?: "day" | "hour" | "month") =>
  ({ name: "at", displayName: "At", baseType: "datetime", ...(unit ? { unit } : {}) }) as const;
const ORDERS = {
  name: "orders",
  displayName: "Orders",
  baseType: "integer",
  kind: "aggregation",
  additive: true,
} as const;
const AVERAGE = {
  name: "average",
  displayName: "Average",
  baseType: "float",
  kind: "aggregation",
  additive: false,
} as const;

/** `count` days from a date, numbered from 1: the first in the lightest color, the last in the darkest. */
function days(
  from: { year: number; month: number; day: number },
  count: number,
  { timeZone = "UTC", weekStart }: { timeZone?: string; weekStart?: WeekStart } = {},
): ResultSet {
  const result = fixtures.makeResult(
    [time("day"), ORDERS],
    fixtures.periods(from, count, "day", timeZone).map((day, index) => [day, index + 1]),
    { timeZone },
  );
  return weekStart === undefined ? result : { ...result, weekStart };
}

interface Seen {
  drawing: ChartDrawing;
  notices: string[];
  description: string;
  /** The cells by their column from the left and their row from the top, in the order of their days. */
  cells: { column: number; row: number; box: Box }[];
}

/** A calendar drawn and read back; `cells` in reading order of its layout. */
async function seen(
  result: ResultSet,
  settings: StoredSettings = {},
  context: Partial<VizContext> = {},
): Promise<Seen> {
  const drawn = await draw("calendar", result, settings, { ...staticContext(), ...context });
  if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
  const read = readDrawing(render(drawn.drawing, result));
  const plot = read.plots[0];
  if (plot === undefined) throw new Error("no plot");
  const across = [...new Set(read.boxes.map((box) => Math.round(box.x0)))].sort((a, b) => a - b);
  const height = (plot.y1 - plot.y0) / (layoutOf(drawn.drawing) === "weeks" ? 7 : 1);
  const cells = read.boxes.map((box) => ({
    column: across.indexOf(Math.round(box.x0)),
    row: Math.round((box.y0 - plot.y0) / height),
    box,
  }));
  cells.sort((a, b) => a.column - b.column || a.row - b.row);
  return {
    drawing: drawn.drawing,
    notices: noticeTexts(drawn.notices),
    description: read.description,
    cells,
  };
}

/** How a calendar was laid out. */
const layoutOf = (drawing: ChartDrawing) =>
  specOf(drawing.options.marks[0])?.calendar as "weeks" | "months";

const places = (cells: Seen["cells"]) => cells.map(({ column, row }) => [column, row]);

describe("whether a calendar fits", () => {
  const fit = (result: ResultSet) => calendar.suitability(result.columns, resultStats(result));

  it("is offered for a number a day, more for two weeks of days than for fewer, and never chosen of itself", () => {
    const year = fit(ordersByDay());
    const week = fit(days({ year: 2026, month: 1, day: 5 }, 7));
    expect(year).toMatchObject({ fits: true, score: 0.6 });
    expect(week).toMatchObject({ fits: true, score: 0.3 });
    expect("automatic" in year ? year.automatic : undefined).toBeUndefined();
    const example = ordersByDay();
    expect(registry.automatic(example.columns, resultStats(example))).not.toBe("calendar");
  });

  it("takes hours and single times where their number adds up, and says why it does not where it does not", () => {
    const hours = (measure: typeof ORDERS | typeof AVERAGE) =>
      fixtures.makeResult(
        [time("hour"), measure],
        fixtures.periods({ year: 2026, month: 1 }, 48, "hour").map((hour) => [hour, 1]),
      );
    expect(fit(hours(ORDERS))).toMatchObject({ fits: true, score: 0.2 });
    expect(fit(hours(AVERAGE))).toEqual({
      fits: false,
      reason:
        "Needs one row for each day: its number does not add up, so rows of one day cannot be combined.",
    });
  });
});

describe("a calendar's weeks", () => {
  // March 1, 2026 is a Sunday.
  const from = { year: 2026, month: 3, day: 1 };

  it("start on the day the result's run started them on", async () => {
    // Weeks from Monday: the Sunday ends one week, and the Monday begins the next.
    expect(places((await seen(days(from, 2, { weekStart: 1 }))).cells)).toEqual([
      [0, 6],
      [1, 0],
    ]);
    // From Sunday: both are in one week.
    expect(places((await seen(days(from, 2, { weekStart: 0 }))).cells)).toEqual([
      [0, 0],
      [0, 1],
    ]);
    // From Saturday: they are its second and third days.
    expect(places((await seen(days(from, 2, { weekStart: 6 }))).cells)).toEqual([
      [0, 1],
      [0, 2],
    ]);
  });

  it("start on Monday in a result nobody ran", async () => {
    const { cells, drawing } = await seen(days(from, 2));
    expect(places(cells)).toEqual([
      [0, 6],
      [1, 0],
    ]);
    expect(drawing.options.weekStart).toBe("mon");
  });

  it("run on across a year's end: its last days and the next year's first share a week", async () => {
    // Monday, December 29, 2025 to Sunday, January 4, 2026, and the Monday after.
    const { cells } = await seen(days({ year: 2025, month: 12, day: 29 }, 8));
    expect(places(cells)).toEqual([...Array.from({ length: 7 }, (_, row) => [0, row]), [1, 0]]);
  });

  it("are the result's zone's days, through a clock change", async () => {
    // New York's clocks go forward on Sunday, March 8, 2026: a day of 23 hours.
    const { cells, notices } = await seen(
      days({ year: 2026, month: 3, day: 6 }, 5, { timeZone: NEW_YORK }),
      {},
      { timeZone: NEW_YORK },
    );
    expect(places(cells)).toEqual([
      [0, 4],
      [0, 5],
      [0, 6],
      [1, 0],
      [1, 1],
    ]);
    expect(notices).toEqual([]);
  });
});

describe("a calendar's months", () => {
  it("are set apart by a line down to a month's first day, over it, and on to the end", async () => {
    // Weeks from Monday; February 1, 2026 is a Sunday, the last of its week.
    const { drawing } = await seen(days({ year: 2026, month: 1, day: 26 }, 14));
    expect(drawing.annotations).toEqual(["month edges down", "month edges across"]);
    const tables = drawing.options.marks
      .slice(1)
      .map((mark) => (mark as { table?: unknown }).table);
    const [down, across] = tables as {
      length: number;
      value(field: string, row: number): unknown;
    }[];
    if (down === undefined || across === undefined) throw new Error("no edges");
    const row = (table: typeof down, fields: string[], at: number) =>
      fields.map((field) => table.value(field, at));
    // The week of January 26 is the first drawn: no line is left of it. Six days of January
    // stand over February's first, whose top the line follows, then the next week's left side.
    const week = Date.UTC(2026, 0, 26);
    const next = Date.UTC(2026, 1, 2);
    expect(down.length).toBe(1);
    expect(row(down, ["x", "from", "to"], 0)).toEqual([next, 1 - 6 / 7, 1]);
    expect(across.length).toBe(1);
    expect(row(across, ["y", "from", "to"], 0)).toEqual([1 - 6 / 7, week, next]);
  });

  it("are a row each where laid out so, the same date under the same date", async () => {
    const result = days({ year: 2026, month: 1, day: 30 }, 5);
    const { cells, drawing } = await seen(result, { layout: "months" });
    expect(drawing.annotations).toBeUndefined();
    // January 30 and 31 stand in the first row, February 1 to 3 in the second, further left.
    const tops = [...new Set(cells.map(({ box }) => Math.round(box.y0)))].sort((a, b) => a - b);
    expect(tops).toHaveLength(2);
    const february = cells.filter(({ box }) => Math.round(box.y0) === tops[1]);
    const january = cells.filter(({ box }) => Math.round(box.y0) === tops[0]);
    expect([january.length, february.length]).toEqual([2, 3]);
    expect(Math.max(...february.map(({ box }) => box.x1))).toBeLessThan(
      Math.min(...january.map(({ box }) => box.x0)),
    );
  });

  it("are the layout for more days than a year of weeks holds, unless a person chose the other", async () => {
    const start = { year: 2025, month: 1, day: 1 };
    expect(layoutOf((await seen(days(start, 366))).drawing)).toBe("weeks");
    const long = days(start, 400);
    expect(layoutOf((await seen(long)).drawing)).toBe("months");
    expect(layoutOf((await seen(long, { layout: "weeks" })).drawing)).toBe("weeks");
  });
});

describe("rows of one day", () => {
  it("are added up in the result's zone where their number adds up, to the last digit", async () => {
    // Two days of hours in New York, one of them of 23 hours; each hour's number is past 2^53.
    const large = 2n ** 53n + 1n;
    const hours = fixtures.periods({ year: 2026, month: 3, day: 8 }, 47, "hour", NEW_YORK);
    const result = fixtures.makeResult(
      [time("hour"), { ...ORDERS, encoding: "string" }],
      hours.map((hour) => [hour, String(large)]),
      { timeZone: NEW_YORK },
    );
    const { cells, description, notices, drawing } = await seen(result, {}, { timeZone: NEW_YORK });
    expect(places(cells)).toEqual([
      [0, 6],
      [1, 0],
    ]);
    expect(notices).toEqual([]);
    expect(drawing.marks.days?.members?.map((rows) => rows.length)).toEqual([23, 24]);
    expect(description).toContain((large * 23n).toLocaleString("en-US"));
    expect(description).toContain((large * 24n).toLocaleString("en-US"));
    const { implementation } = await import("../../src/visualizations/calendar/implementation.ts");
    expect(faultsOf(implementation, "calendar", result, {})).toEqual([]);
  });

  it("stand for their whole day when clicked", async () => {
    const hours = fixtures.periods({ year: 2026, month: 3, day: 8 }, 47, "hour", NEW_YORK);
    const result = fixtures.makeResult(
      [time("hour"), ORDERS],
      hours.map((hour, index) => [hour, index]),
      { timeZone: NEW_YORK },
    );
    const { drawing } = await seen(result, {}, { timeZone: NEW_YORK });
    const info = drawing.marks.days;
    if (info === undefined) throw new Error("no days");
    const from = zonedToEpoch({ year: 2026, month: 3, day: 8 }, NEW_YORK);
    // Herceg gives a calendar's day its row, and no groups.
    const click = itemClick(info.table, { markId: "days", row: 0, groups: [] });
    expect(clickedValues(click, { result, drawing })).toMatchObject([
      { column: "at", from, to: bucketEnd(from, "day", NEW_YORK) },
      { column: "orders", of: { length: 23 }, whole: true },
    ]);
  });

  it("stand for the day from midnight to midnight when the column holds plain dates", async () => {
    // The day New York's clocks go forward has 23 hours.
    const dates = [7, 8].map((day) => zonedToEpoch({ year: 2026, month: 3, day }, NEW_YORK));
    const result = fixtures.makeResult(
      [{ name: "on", displayName: "On", baseType: "date", kind: "breakout" }, ORDERS],
      dates.map((date, index) => [date, index + 1]),
      { timeZone: NEW_YORK },
    );
    const { drawing } = await seen(result, {}, { timeZone: NEW_YORK });
    const info = drawing.marks.days;
    if (info === undefined) throw new Error("no days");
    const clicked = [0, 1].map((row) =>
      clickedValues(itemClick(info.table, { markId: "days", row, groups: [] }), {
        result,
        drawing,
      }),
    );
    expect(clicked.map(([day]) => day)).toEqual(
      dates.map((from, index) => ({
        column: "on",
        from,
        to: from + (index === 0 ? 24 : 23) * 3_600_000,
      })),
    );
  });

  it("show the last where their number does not add up, and the others are counted", async () => {
    const noon = Date.UTC(2026, 0, 5, 12);
    const result = fixtures.makeResult(
      [time(), AVERAGE],
      [
        [noon, 1.5],
        [noon + 3_600_000, 2.5],
        [noon + 86_400_000, 8],
      ],
    );
    const { notices, description, cells } = await seen(result, { date: "at", color: "average" });
    expect(cells).toHaveLength(2);
    expect(notices).toEqual(["1 row has the same day as a later row; the later one is shown."]);
    expect(description).toContain("from 2.5 to 8");
  });
});

describe("days without room", () => {
  it("are the earliest, whole weeks of them, and counted as days", async () => {
    // Ten years in columns of weeks on the smallest card: 61 weeks fit.
    const small = { width: 240, height: 160 };
    const ten = days({ year: 2016, month: 1, day: 1 }, 3653);
    const { drawing, notices } = await seen(ten, { layout: "weeks" }, small);
    const info = drawing.marks.days;
    if (info === undefined) throw new Error("no days");
    const drawn = info.table.length;
    expect(notices).toEqual([
      `${(3653 - drawn).toLocaleString("en-US")} earlier days are not shown, for want of room.`,
    ]);
    // The first day drawn begins a week, and the last is the result's last.
    const times = info.table.numbers("at");
    expect(new Date(times[0] ?? 0).getUTCDay()).toBe(1);
    expect(times[drawn - 1]).toBe(Date.UTC(2025, 11, 31));
    expect(drawn).toBeGreaterThan(7 * 52);
  });

  it("are none in a row a month, which holds the ten years of them", async () => {
    const ten = days({ year: 2016, month: 1, day: 1 }, 3653);
    const { notices } = await seen(ten, {}, { width: 960, height: 720 });
    expect(notices).toEqual([]);
  });
});

describe("a day with no number", () => {
  it("is an empty place, and a row with no day is counted", async () => {
    const [first = 0, second = 0, third = 0] = fixtures.periods(
      { year: 2026, month: 1, day: 5 },
      3,
      "day",
    );
    const result = fixtures.makeResult(
      [time("day"), ORDERS],
      [
        [first, 4],
        [second, null],
        [third, 6],
        [null, 9],
      ],
    );
    const { cells, notices } = await seen(result);
    expect(places(cells)).toEqual([
      [0, 0],
      [0, 2],
    ]);
    expect(notices).toEqual(["1 row has no At and is not shown."]);
  });
});
