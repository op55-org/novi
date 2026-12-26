import type { ResultSet } from "@novi/core";
import * as fixtures from "../src/fixtures.ts";
import type { StoredSettings, VizContext } from "../src/index.ts";
import { withResources } from "./helpers.ts";

/**
 * Every distinct thing a built-in visualization says of itself, by its
 * English text, with a state that makes it say it: beside the drawing
 * (`beside`, in `Drawn.notices`, its description, and its exports), in
 * the settings panel only (`panel`, a column dropped from a list), in
 * place of the drawing (`instead`, a column chosen that is gone), or in
 * the drawing itself (`drawing`, a cell's or a total's words). The suite
 * (`every.ts`) fails on anything said beside a drawing, in the panel, or
 * in its place that is not here, so a new one is read before it ships.
 */
export interface NoticeCase {
  source: string;
  where: "beside" | "panel" | "instead" | "drawing";
  type: string;
  result: () => ResultSet;
  settings: StoredSettings;
  context?: VizContext;
}

const MONTH = { name: "month", displayName: "Month", baseType: "datetime", unit: "month" } as const;
const DAY = { name: "day", displayName: "Day", baseType: "datetime", unit: "day" } as const;
const TEAM = { name: "team", displayName: "Team", baseType: "string" } as const;
const REGION = { name: "region", displayName: "Region", baseType: "string" } as const;
const COUNT = {
  name: "count",
  displayName: "Count",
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
const [JAN = 0, FEB = 0, MAR = 0] = fixtures.periods({ year: 2026, month: 1 }, 3, "month");

/** Counts by month: `rows` of `[month, count]`. */
const byMonth = (rows: readonly (readonly (number | null)[])[]) =>
  fixtures.makeResult([MONTH, COUNT], rows);
/** Counts by team: A 3, B 10, C 6. */
const byTeam = () =>
  fixtures.makeResult(
    [TEAM, COUNT],
    [
      ["A", 3],
      ["B", 10],
      ["C", 6],
    ],
  );
/** `values` counts of one team in 1,025 regions: more headings than a pivot's grid takes of one value. */
const manyRegions = (values: number) =>
  fixtures.makeResult(
    [
      TEAM,
      REGION,
      ...[COUNT, { ...COUNT, name: "returns", displayName: "Returns" }].slice(0, values),
    ],
    Array.from({ length: 1025 }, (_, i) => ["A", `R${i}`, 1, 2].slice(0, 2 + values)),
  );
/** Counts by month and team, of both signs. */
const signed = () =>
  fixtures.makeResult(
    [MONTH, TEAM, COUNT],
    [
      [JAN, "A", -10],
      [JAN, "B", 20],
      [FEB, "A", 30],
      [FEB, "B", -40],
    ],
  );
/** Jobs of teams, each from a start to an end, at days of January 2026. */
const jobs = (rows: readonly (readonly [string, number, number | null])[]) =>
  fixtures.makeResult(
    [
      TEAM,
      { name: "started_at", displayName: "Started at", baseType: "datetime", kind: "raw" },
      { name: "ended_at", displayName: "Ended at", baseType: "datetime", kind: "raw" },
    ],
    rows.map(([team, from, to]) => [
      team,
      Date.UTC(2026, 0, from),
      to === null ? null : Date.UTC(2026, 0, to),
    ]),
  );
/** Averages by team and region, A and East on two rows. */
const averages = () => fixtures.averageByTeamAndRegion();
/** Flows from one name to another. */
const flows = (rows: readonly (readonly (string | number)[])[]) =>
  fixtures.makeResult(
    [
      { name: "source", displayName: "From", baseType: "string" },
      { name: "target", displayName: "To", baseType: "string" },
      COUNT,
    ],
    rows,
  );

export const NOTICES: readonly NoticeCase[] = [
  {
    source:
      "The street map did not load. Ask an administrator to check the tile service and the CORS setting.",
    where: "beside",
    type: "map",
    result: fixtures.customersByCity,
    settings: {},
    context: { ...withResources, baseMapFailure: "load" },
  },
  {
    source: "The street map needs more room. Expand the chart to see it.",
    where: "beside",
    type: "map",
    result: fixtures.customersByCity,
    settings: {},
    context: { ...withResources, baseMapFailure: "layout" },
  },
  {
    source: "Point size shows {column}. There is no room for its key.",
    where: "beside",
    type: "scatter",
    result: () =>
      fixtures.makeResult(
        [
          { ...COUNT, name: "point_x" },
          { ...COUNT, name: "point_y" },
          {
            ...COUNT,
            displayName:
              "Customers who made a purchase in this particular region during the previous quarter",
          },
        ],
        [
          [1, 2, 100],
          [2, 3, 340],
        ],
      ),
    settings: { x: "point_x", y: "point_y", size: "count", legend: "right" },
  },
  {
    source: "Color shows {column}. There is no room for its key.",
    where: "beside",
    type: "heatmap",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        [
          ["A", "East", 3],
          ["B", "West", 10],
        ],
      ),
    settings: {},
    context: { ...withResources, width: 125, height: 62 },
  },
  {
    source: "Shares of {column} in the chart are approximate.",
    where: "beside",
    type: "bar",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, { ...COUNT, encoding: "string" }],
        [
          ["A", "East", "9007199254740993"],
          ["A", "West", "9007199254740993"],
        ],
      ),
    settings: { x: "team", series: "region", stack: "normalized" },
  },
  {
    source: "{column} values are approximate because the data source rounded them.",
    where: "beside",
    type: "table",
    result: () => fixtures.makeResult([{ ...COUNT, baseType: "decimal", lossy: true }], [[0.1]]),
    settings: {},
  },
  {
    source: "Some {column} values could not be read and appear as missing.",
    where: "beside",
    type: "table",
    result: () =>
      fixtures.makeResult(
        [{ ...COUNT, baseType: "decimal", lossy: true, unread: true }],
        [[1.5], [null]],
      ),
    settings: {},
  },
  {
    source: "Some {column} values are infinite or cannot be shown, and appear as missing.",
    where: "beside",
    type: "table",
    result: () =>
      fixtures.makeResult(
        [TEAM, { ...AVERAGE, nonFinite: true }],
        [
          ["A", 1.5],
          ["B", null],
        ],
      ),
    settings: {},
  },
  {
    source:
      "Some {column} labels and totals are approximate. From the original values: {examples}.",
    where: "beside",
    type: "pie",
    result: () =>
      fixtures.makeResult(
        [TEAM, { ...COUNT, encoding: "string" }],
        [
          ["A", "9007199254740993"],
          ["A", "9007199254740993"],
          ["B", "18014398509481985"],
        ],
      ),
    settings: {},
  },
  // The rows a drawing does not draw as they are.
  {
    source: "Showing the first {count} rows.",
    where: "beside",
    type: "bar",
    result: () => fixtures.makeResult(byTeam().columns, [["A", 3]], { truncated: true }),
    settings: {},
  },
  // Rows in no particular order, as the line under the answer says them.
  {
    source: "Showing {count} rows, in no particular order.",
    where: "beside",
    type: "bar",
    result: () => ({
      ...fixtures.makeResult(byTeam().columns, [["A", 3]], { truncated: true }),
      someRows: { of: 1_200_000_000 },
    }),
    settings: {},
  },
  {
    source: "Showing the first {count} rows the database returned.",
    where: "beside",
    type: "bar",
    result: () => ({
      ...fixtures.makeResult(byTeam().columns, [["A", 3]], { truncated: true }),
      someRows: { of: null },
    }),
    settings: {},
  },
  {
    source: "{count} rows have a {column} that no place has and are not shown.",
    where: "beside",
    type: "map",
    result: () =>
      fixtures.makeResult(
        [
          { name: "city", displayName: "City", baseType: "string" },
          { name: "lat", displayName: "Lat", baseType: "float", semanticType: "latitude" },
          { name: "lon", displayName: "Lon", baseType: "float", semanticType: "longitude" },
        ],
        [
          ["Kotor", 42.425, 18.771],
          ["Budva", 142.291, 18.84],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows have no {column} and are not shown.",
    where: "beside",
    type: "line",
    result: () =>
      byMonth([
        [JAN, 1],
        [null, 2],
        [MAR, 3],
      ]),
    settings: {},
  },
  {
    source: "{count} rows have an infinite {column} and are not shown.",
    where: "beside",
    type: "line",
    result: () =>
      byMonth([
        [JAN, 1],
        [FEB, Number.POSITIVE_INFINITY],
        [MAR, 3],
      ]),
    settings: {},
  },
  {
    source: "{count} rows have a {column} too large to draw and are not shown.",
    where: "beside",
    type: "pie",
    // A number of four hundred digits, which no double is near.
    result: () =>
      fixtures.makeResult(
        [TEAM, { ...COUNT, encoding: "string" }],
        [
          ["A", "3"],
          ["B", "9".repeat(400)],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows have a negative {column} and are not shown.",
    where: "beside",
    type: "pie",
    result: () =>
      fixtures.makeResult(
        [TEAM, COUNT],
        [
          ["A", 3],
          ["B", -1],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows have a {column} of zero or less and are not shown.",
    where: "beside",
    type: "sankey",
    result: () =>
      flows([
        ["A", "B", 3],
        ["B", "C", 0],
      ]),
    settings: {},
  },
  {
    source: "{count} rows have the same {place} as a later row; the later one is shown.",
    where: "beside",
    type: "radar",
    // Averages, which do not add up: rows of a counted spoke are summed.
    result: () =>
      fixtures.makeResult(
        [TEAM, AVERAGE],
        [
          ["A", 3],
          ["B", 10],
          ["C", 6],
          ["A", 4],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows flow back to where they came from and are not shown.",
    where: "beside",
    type: "sankey",
    result: () =>
      flows([
        ["A", "B", 3],
        ["B", "A", 2],
      ]),
    settings: {},
  },
  {
    source: "{count} rows have an open or close outside their low and high and are not shown.",
    where: "beside",
    type: "candlestick",
    result: () => {
      // A week whose open is above its high.
      const result = fixtures.weeklyExchangeRate();
      const open = result.data[1];
      if (Array.isArray(open)) (open as (number | null)[])[3] = 2;
      return result;
    },
    settings: {},
  },
  {
    source: "Only the first of {count} rows is shown.",
    where: "beside",
    type: "number",
    result: byTeam,
    settings: {},
  },
  {
    source: "{count} earlier periods are not shown.",
    where: "beside",
    type: "trend",
    result: () =>
      byMonth([
        [JAN, 1],
        [FEB, 2],
        [MAR, 3],
      ]),
    settings: { sparkline: false },
  },
  {
    source: "{count} earlier days are not shown, for want of room.",
    where: "beside",
    type: "calendar",
    // Five years in a column a week, in a drawing 640 pixels wide.
    result: () =>
      fixtures.makeResult(
        [DAY, COUNT],
        fixtures.periods({ year: 2021, month: 1 }, 1826, "day").map((day, at) => [day, at + 1]),
      ),
    settings: { layout: "weeks" },
  },
  {
    source: "{count} rows have a {column} that is not on the map and are not shown.",
    where: "beside",
    type: "countries",
    result: () =>
      fixtures.makeResult(
        [
          {
            name: "country",
            displayName: "Country",
            baseType: "string",
            semanticType: "country",
          },
          COUNT,
        ],
        [
          ["France", 3],
          ["Atlantis", 10],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows have no other {column} to compare with and are not shown.",
    where: "beside",
    type: "change",
    // B has no count before.
    result: () =>
      fixtures.makeResult(
        [
          { name: "team", displayName: "Team", baseType: "string" },
          { name: "version", displayName: "Version", baseType: "string" },
          COUNT,
        ],
        [
          ["A", "Plan", 3],
          ["A", "Actual", 5],
          ["B", "Actual", 4],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows end before they start and are not shown.",
    where: "beside",
    type: "timeline",
    result: () =>
      jobs([
        ["A", 2, 9],
        ["B", 8, 3],
      ]),
    settings: {},
  },
  {
    source: "{count} rows have no {column} and are drawn as still open.",
    where: "beside",
    type: "timeline",
    result: () =>
      jobs([
        ["A", 2, 9],
        ["B", 4, null],
      ]),
    settings: {},
  },
  {
    source: "{count} rows are not shown, for want of room.",
    where: "beside",
    type: "timeline",
    // Eighty jobs of one team at one time, in a drawing 360 pixels high.
    result: () => jobs(Array.from({ length: 80 }, () => ["A", 2, 9] as const)),
    settings: {},
  },
  {
    source: "{count} rows go past the ends set for the axis and are cut off.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { yMax: 5 },
  },
  {
    source: "{count} rows go past the ends set for the dial and are cut off.",
    where: "beside",
    type: "gauge",
    result: () => fixtures.totalRevenue(),
    settings: { min: 0, max: 10 },
  },
  {
    source: "{count} rows share a cell, and values of {column} cannot be combined.",
    where: "beside",
    type: "pivot",
    result: averages,
    settings: {},
  },
  {
    source: "{count} smaller slices are gathered as “{other}”.",
    where: "beside",
    type: "pie",
    result: byTeam,
    settings: { maxSlices: 2 },
  },
  {
    source:
      "{count} rows are not shown: their {column} is not among the {limit} with the most rows.",
    where: "beside",
    type: "violin",
    // Forty-one teams, one more than there is room for, the last of one row.
    result: () =>
      fixtures.makeResult(
        [
          { ...TEAM, kind: "raw" },
          {
            name: "amount",
            displayName: "Amount",
            baseType: "float",
            kind: "raw",
            role: "measure",
          },
        ],
        Array.from({ length: 81 }, (_, index) => [`Team ${(index % 41) + 1}`, index]),
      ),
    settings: {},
  },
  {
    source:
      "{count} series are drawn with no legend, for want of room to name them; point at one to see its name.",
    where: "beside",
    type: "bar",
    // Sixty series: a legend naming them would take most of a card.
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        Array.from({ length: 60 }, (_, index) => ["North", `Region number ${index}`, index + 1]),
      ),
    settings: { x: "team", series: "region" },
  },
  {
    source: "{step} is drawn at its own amount, {amount}; the steps before it add up to {total}.",
    where: "beside",
    type: "waterfall",
    // A closing balance ten short of the steps before it.
    result: () =>
      fixtures.makeResult(
        [TEAM, COUNT],
        [
          ["Revenue", 100],
          ["Costs", -40],
          ["Profit", 50],
        ],
      ),
    settings: { x: "team", y: "count", closing: "last" },
  },
  // The settings a drawing could not use as saved.
  {
    source:
      "Stacking adds values up, and {column} does not add up; the values are drawn overlapping.",
    where: "beside",
    type: "area",
    result: () =>
      fixtures.makeResult(
        [MONTH, TEAM, AVERAGE],
        [
          [JAN, "A", 1],
          [JAN, "B", 2],
        ],
      ),
    settings: { stack: "stacked" },
  },
  {
    source:
      "Stacking adds values up, and {column} does not add up; the values are drawn side by side.",
    where: "beside",
    type: "bar",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, AVERAGE],
        [
          ["A", "East", 1],
          ["A", "West", 2],
          ["B", "East", 3],
        ],
      ),
    settings: { x: "team", series: "region", stack: "stacked" },
  },
  {
    source: "Stacking to 100% needs values of zero or more; the values are stacked as they are.",
    where: "beside",
    type: "bar",
    result: signed,
    settings: { stack: "normalized" },
  },
  {
    source: "Bars start at zero, which a logarithmic axis cannot show; the axis is linear.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { yScale: "log" },
  },
  {
    source: "Areas start at zero, which a logarithmic axis cannot show; the axis is linear.",
    where: "beside",
    type: "area",
    result: () =>
      byMonth([
        [JAN, 1],
        [FEB, 2],
        [MAR, 3],
      ]),
    settings: { yScale: "log" },
  },
  {
    source: "A logarithmic axis cannot show values of zero or less; the axis is linear.",
    where: "beside",
    type: "line",
    result: () =>
      byMonth([
        [JAN, 0],
        [FEB, 2],
        [MAR, 3],
      ]),
    settings: { yScale: "log" },
  },
  {
    source: "Values are not written on stacked areas.",
    where: "beside",
    type: "area",
    result: () =>
      fixtures.makeResult(
        [MONTH, TEAM, COUNT],
        [
          [JAN, "A", 1],
          [JAN, "B", 2],
          [FEB, "A", 3],
          [FEB, "B", 4],
        ],
      ),
    settings: { stack: "stacked", labels: true },
  },
  {
    source:
      "{setting} could not be used as saved; with this many series, each value's color is shown.",
    where: "beside",
    type: "line",
    result: () => fixtures.revenueAndOrdersByMonthAndCategory(),
    settings: { seriesSettings: { '["count","Books"]': { color: "#2b8a3e" } } },
  },
  {
    source: "Totals are left out: some values do not add up (averages, distinct counts).",
    where: "beside",
    type: "pivot",
    result: averages,
    settings: { totals: true },
  },
  {
    source: "Logarithmic colors need values above zero; the colors are linear.",
    where: "beside",
    type: "heatmap",
    result: () =>
      fixtures.makeResult(
        [
          { name: "team", displayName: "Team", baseType: "string" },
          { name: "region", displayName: "Region", baseType: "string" },
          { name: "v", displayName: "V", baseType: "integer", kind: "aggregation" },
        ],
        [
          ["A", "East", 0],
          ["B", "East", 10],
        ],
      ),
    settings: { colorScale: "log" },
  },
  {
    source: "{count} rows are not shown: their links are not among the {limit} widest.",
    where: "beside",
    type: "network",
    // Every pair of 24 places: 552 links, more than are drawn.
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        Array.from({ length: 24 * 24 }, (_, at) => [
          `P${Math.floor(at / 24)}`,
          `P${at % 24}`,
          at + 1,
        ]).filter(([from, to]) => from !== to),
      ),
    settings: {},
  },
  {
    source: "{count} rows link something to itself and are not shown.",
    where: "beside",
    type: "network",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        [
          ["A", "B", 3],
          ["B", "B", 2],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows have no {column}: what they name is drawn with no link.",
    where: "beside",
    type: "network",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        [
          ["A", "B", 3],
          ["C", null, 2],
        ],
      ),
    settings: {},
  },
  {
    source: "{count} rows are of smaller groups, drawn as part of the group around them.",
    where: "beside",
    type: "tree",
    // Seventy regions in two teams, more than there is room for.
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        Array.from({ length: 70 }, (_, at) => [`Team ${at % 2}`, `Region ${at}`, at + 1]),
      ),
    settings: {},
  },
  {
    source: "{setting}: at least {least} are needed; those that fit are drawn.",
    where: "beside",
    type: "tree",
    result: fixtures.revenueByProduct,
    settings: { path: ["product__title"] },
  },
  {
    source: "{setting}: {column} is chosen twice and used once.",
    where: "beside",
    type: "treemap",
    result: fixtures.revenueByProduct,
    settings: { path: ["product__title", "product__title"] },
  },
  {
    source: "{setting}: {column} is left out; no more than {limit} can be used.",
    where: "beside",
    type: "funnel",
    result: fixtures.revenueByProduct,
    settings: { path: ["product__title", "product__category"] },
  },
  {
    source: "Hexagons need rows; the question's bins are drawn as squares.",
    where: "beside",
    type: "density",
    result: fixtures.ordersByTotalAndDiscountBins,
    settings: { shape: "hexagons" },
  },
  {
    source: "The question groups both numbers into bins; those are the cells drawn.",
    where: "beside",
    type: "density",
    result: fixtures.ordersByTotalAndDiscountBins,
    settings: { cells: 20 },
  },
  {
    source: "A logarithmic axis needs values above zero; the x axis is linear.",
    where: "beside",
    type: "scatter",
    result: () =>
      fixtures.makeResult(
        [
          { name: "x", displayName: "X", baseType: "integer", kind: "aggregation" },
          { name: "y", displayName: "Y", baseType: "integer", kind: "aggregation" },
        ],
        [
          [-1, 10],
          [2, 20],
        ],
      ),
    settings: { xScale: "log" },
  },
  {
    source: "A logarithmic axis needs values above zero; the y axis is linear.",
    where: "beside",
    type: "scatter",
    result: () =>
      fixtures.makeResult(
        [
          { name: "x", displayName: "X", baseType: "integer", kind: "aggregation" },
          { name: "y", displayName: "Y", baseType: "integer", kind: "aggregation" },
        ],
        [
          [1, -10],
          [2, 20],
        ],
      ),
    settings: { yScale: "log" },
  },
  {
    source: "A logarithmic axis starts above zero; the axis starts where the values do.",
    where: "beside",
    type: "line",
    result: () => fixtures.revenueByMonth(),
    settings: { y: ["sum_total"], yScale: "log", yMin: 0 },
  },
  {
    source: "A logarithmic axis ends above zero; the axis ends where the values do.",
    where: "beside",
    type: "line",
    result: () => fixtures.revenueByMonth(),
    settings: { y: ["sum_total"], yScale: "log", yMax: -1 },
  },
  {
    source: "The axis must end above where it starts; its ends are chosen from the values.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { yMin: 5, yMax: 1 },
  },
  {
    source: "The dial must end above where it starts; its end was chosen from the value.",
    where: "beside",
    type: "gauge",
    result: () => fixtures.totalRevenue(),
    settings: { min: 10, max: 1 },
  },
  {
    source: "A goal must be above zero; one was chosen from the value.",
    where: "beside",
    type: "progress",
    result: () => fixtures.totalRevenue(),
    settings: { goal: -1 },
  },
  {
    source: "{goal} ({value}) is outside what the chart shows.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { goal: 40, yMax: 20 },
  },
  {
    source: "The goal was set for {column}; it is drawn for {instead}.",
    where: "beside",
    type: "bar",
    result: () => fixtures.revenueByMonth(),
    settings: { y: ["sum_total"], goal: 500_000, goalFor: "count" },
  },
  {
    source: "{setting} could not be used as saved; “{option}” is shown.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { sort: "sideways" },
  },
  {
    source: "{setting} could not be used as saved; it is on.",
    where: "beside",
    type: "pie",
    result: byTeam,
    settings: { labels: "yes" },
  },
  {
    source: "{setting} could not be used as saved; it is off.",
    where: "beside",
    type: "line",
    result: () => fixtures.revenueByMonth(),
    settings: { y: ["sum_total"], labels: "yes" },
  },
  {
    source: "{setting} could not be used as saved; it is {number}.",
    where: "beside",
    type: "pie",
    result: byTeam,
    settings: { maxSlices: "many" },
  },
  {
    source: "{setting} could not be used as saved; it is automatic.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { yMax: "high" },
  },
  {
    source: "{setting} could not be used as saved; “{text}” is shown.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { yTitle: 3 },
  },
  {
    source: "{setting} could not be used as saved; it is left empty.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { title: 3 },
  },
  {
    source: "{setting} could not be used as saved; the automatic color is shown.",
    where: "beside",
    type: "bar",
    result: () =>
      fixtures.makeResult(
        [TEAM, REGION, COUNT],
        [
          ["A", "East", 1],
          ["A", "West", 2],
          ["B", "East", 3],
        ],
      ),
    settings: { x: "team", series: "region", seriesSettings: { East: { color: "ochre" } } },
  },
  {
    source: "{setting} could not be used as saved; “{chosen}” is shown.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { x: 3 },
  },
  {
    source: "{setting} could not be used as saved; none is chosen.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { series: 3 },
  },
  {
    source: "{count} saved settings could not be used.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { sort: "sideways", legend: "sideways" },
  },
  {
    source: "The saved format cannot be used for {column}; its usual format is shown.",
    where: "beside",
    type: "bar",
    result: byTeam,
    settings: { columns: { team: { display: { format: { style: "percent" } } } } },
  },
  {
    source: "The format {column} has in the data model cannot be used; its usual format is shown.",
    where: "beside",
    type: "bar",
    result: () => {
      const result = byTeam();
      return {
        ...result,
        columns: result.columns.map((column) =>
          column.name === "team"
            ? { ...column, display: { format: { style: "percent" } } }
            : column,
        ),
      };
    },
    settings: {},
  },
  {
    source:
      "{setting} could not be used as saved; {count} bands cover no part of the dial and are not shown.",
    where: "beside",
    type: "gauge",
    result: byTeam,
    settings: { value: "count", min: 0, max: 100, bands: [{ to: 40 }, { to: 40 }] },
  },
  {
    source:
      "{setting} could not be used as saved; {count} bands' colors cannot be used, and the automatic ones are shown.",
    where: "beside",
    type: "gauge",
    result: byTeam,
    settings: { value: "count", min: 0, max: 100, bands: [{ to: 40, color: "green" }] },
  },
  {
    source:
      "Too many columns for a pivot, so its rows are shown as a table. Choose fewer values or filter “{column}”.",
    where: "beside",
    type: "pivot",
    result: () => manyRegions(2),
    settings: { rows: "team", pivot: "region" },
  },
  {
    source: "Too many columns for a pivot, so its rows are shown as a table. Filter “{column}”.",
    where: "beside",
    type: "pivot",
    result: () => manyRegions(1),
    settings: { rows: "team", pivot: "region" },
  },
  // Said in the panel only, or in place of the drawing.
  {
    source: "A saved setting could not be used.",
    where: "panel",
    type: "table",
    result: byTeam,
    settings: { widths: { gone: 120 } },
  },
  {
    source: "{setting}: “{column}” is no longer in the results.",
    where: "instead",
    type: "bar",
    result: byTeam,
    settings: { y: ["sum_total"], yTitle: "Revenue" },
  },
  {
    source: "{setting}: {column} can no longer be used there.",
    where: "instead",
    type: "bar",
    result: byTeam,
    settings: { y: ["team"] },
  },
  {
    source: "{setting} and {other} cannot both be {column}.",
    where: "instead",
    type: "bar",
    result: averages,
    settings: { x: "team", series: "team" },
  },
  // Written in the drawing itself.
  {
    source: "Several values",
    where: "drawing",
    type: "pivot",
    result: averages,
    settings: {},
  },
  {
    source: "{column} is not totalled",
    where: "drawing",
    type: "table",
    result: averages,
    settings: { totals: true },
  },
];
