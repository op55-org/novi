import type {
  Expr,
  Fingerprint,
  QuestionInfo,
  Stage,
  StructuredQuery,
  TimeUnit,
  WeekStart,
} from "@novi/core";
import { AUTOMATIC_UNIT, call, col, custom, lit, metadataFrom, querySchema } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  asksForBins,
  CHART_POINTS,
  describe as columnsOf,
  DEFAULT_TIME_UNIT,
  exprText,
  fittingRange,
  fittingUnit,
  type Held,
  type KnownTimes,
  knownRange,
  leavesChoices,
  NOT_HELD,
  outputColumns,
  type PeriodLength,
  type ResolvedExpr,
  type ResolveOptions,
  resolve,
  unitNow,
  unitsTaken,
  withBinsTaken,
  withChoices,
  withUnitsTaken,
} from "../src/index.ts";
import { metadata, orders, ordersQuery, people, products, QUESTION, vendors } from "./fixtures.ts";

const at = (text: string) => Date.parse(text);
const HOUR = 3_600_000;
/** A relative period this long, wherever it is from now. */
const lasting = (amount: number, unit: TimeUnit): PeriodLength => ({ amount, unit, start: 0 });

const profile = (min: number | null, max: number | null, complete?: boolean): Fingerprint => ({
  distinctCount: null,
  nullShare: null,
  min,
  max,
  sampledAt: "2026-01-01T00:00:00Z",
  ...(complete === undefined ? {} : { complete }),
});

describe("fittingUnit", () => {
  const unit = (
    held: Partial<Held>,
    known: Partial<KnownTimes> = {},
    timeZone = "UTC",
    weekStart: WeekStart = 1,
  ) =>
    fittingUnit(
      { ...NOT_HELD, ...held },
      { finest: "minute", range: null, ...known },
      { timeZone, weekStart },
    );
  const period = (from: string, to: string) => ({ from: at(from), to: at(to) });

  it("gives a chart no more points than it has room for", () => {
    expect(CHART_POINTS).toBe(100);
  });

  it("keeps to them the night a zone's clock changes, and does not change its mind for it", () => {
    const thisHour = { lengths: [lasting(1, "hour")] };
    expect(unit(thisHour)).toBe("minute");
    // New York's 01:00 hour of 1 November 2026 has 120 minutes; Lord Howe Island's of 5 April, 90.
    expect(unit(thisHour, {}, "America/New_York")).toBe("hour");
    expect(unit(thisHour, {}, "Australia/Lord_Howe")).toBe("minute");
    const twice = period("2026-11-01T05:00Z", "2026-11-01T07:00Z");
    expect(unit(twice, {}, "America/New_York")).toBe("hour");
    // A hundred hours by Chatham's clock at both ends, and one it read before it went back.
    const long = period("2026-03-31T09:15Z", "2026-04-04T14:08Z");
    expect(unit(long, {}, "Pacific/Chatham")).toBe("day");
  });

  it.each<[string, Partial<Held>, TimeUnit]>([
    ["an hour", period("2026-01-15T10:00Z", "2026-01-15T11:00Z"), "minute"],
    ["one day", period("2026-01-15T00:00Z", "2026-01-16T00:00Z"), "hour"],
    ["exactly 100 minutes", period("2026-01-15T10:00Z", "2026-01-15T11:40Z"), "minute"],
    ["a minute more", period("2026-01-15T10:00Z", "2026-01-15T11:41Z"), "hour"],
    ["exactly 100 days", period("2026-01-01T00:00Z", "2026-04-11T00:00Z"), "day"],
    ["a day more", period("2026-01-01T00:00Z", "2026-04-12T00:00Z"), "week"],
    ["100 days and a moment", period("2026-01-01T00:00Z", "2026-04-11T00:00:00.001Z"), "week"],
    ["a year", period("2026-01-01T00:00Z", "2027-01-01T00:00Z"), "week"],
    ["two years", period("2025-01-01T00:00Z", "2027-01-01T00:00Z"), "month"],
    ["ten years", period("2017-01-01T00:00Z", "2027-01-01T00:00Z"), "quarter"],
    ["thirty years", period("1997-01-01T00:00Z", "2027-01-01T00:00Z"), "year"],
    ["longer than a chart has years for", period("1700-01-01T00:00Z", "2027-01-01T00:00Z"), "year"],
    ["an empty period", period("2026-01-15T00:00Z", "2026-01-15T00:00Z"), "minute"],
    ["one that ends before it starts", period("2026-01-15T00:00Z", "2026-01-14T00:00Z"), "minute"],
  ])("takes, for %s, the finest unit that fits", (_, held, expected) => {
    expect(unit(held)).toBe(expected);
  });

  it.each<[PeriodLength, TimeUnit]>([
    [lasting(1, "hour"), "minute"],
    [lasting(1, "day"), "hour"],
    [lasting(7, "day"), "day"],
    [lasting(30, "day"), "day"],
    [lasting(1, "quarter"), "day"],
    [lasting(100, "day"), "day"],
    [lasting(101, "day"), "week"],
    [lasting(12, "month"), "week"],
    [lasting(22, "month"), "week"],
    [lasting(24, "month"), "month"],
    [lasting(100, "month"), "month"],
    [lasting(101, "month"), "quarter"],
    [lasting(26, "year"), "year"],
  ])("measures a relative period by its length: %o", (length, expected) => {
    expect(unit({ lengths: [length] })).toBe(expected);
  });

  it("counts on the report's clock, across its changes", () => {
    // 101 hours from midnight in New York, the night its clocks go back among them: it shows 01:00
    // twice, which is one hour of a chart.
    const back = { from: at("2026-10-31T04:00Z"), to: at("2026-10-31T04:00Z") + 101 * HOUR };
    expect(unit(back, {}, "America/New_York")).toBe("hour");
    expect(unit(back)).toBe("day");
    // The night they go forward leaves an hour out, and no point for it.
    const forward = { from: at("2026-03-07T05:00Z"), to: at("2026-03-07T05:00Z") + 100 * HOUR };
    expect(unit(forward, {}, "America/New_York")).toBe("hour");
    expect(unit({ ...forward, to: forward.to + HOUR }, {}, "America/New_York")).toBe("day");
    // A hundred of New York's days are a hundred and one of another zone's.
    const days = period("2026-01-01T05:00Z", "2026-04-11T04:00Z");
    expect(unit(days, {}, "America/New_York")).toBe("day");
    expect(unit(days)).toBe("week");
  });

  it("counts weeks from the day the installation starts them on", () => {
    // A hundred weeks from a Sunday.
    const weeks = period("2026-03-01T00:00Z", "2028-01-30T00:00Z");
    expect(unit(weeks, {}, "UTC", 0)).toBe("week");
    expect(unit(weeks, {}, "UTC", 1)).toBe("month");
  });

  it("closes a period open at one end by the column's own range, where it is known", () => {
    const range = { min: at("2026-01-01T00:00Z"), max: at("2026-03-31T00:00Z") };
    expect(unit({ from: at("2026-03-01T00:00Z") }, { range })).toBe("day");
    expect(unit({ to: at("2026-01-02T00:00Z") }, { range })).toBe("hour");
    expect(unit({ from: at("2026-03-01T00:00Z") })).toBe(DEFAULT_TIME_UNIT);
    expect(unit({ to: at("2026-03-01T00:00Z") })).toBe(DEFAULT_TIME_UNIT);
    // An end past all that is known says nothing of how far the column goes on.
    expect(unit({ from: at("2026-06-01T00:00Z") }, { range })).toBe(DEFAULT_TIME_UNIT);
  });

  it("fits the column's own range where nothing holds it, and takes the default where that is not known", () => {
    const range = { min: at("2026-01-01T00:00Z"), max: at("2026-03-31T00:00Z") };
    expect(unit({}, { range })).toBe("day");
    expect(unit({}, { range: { min: range.min, max: range.min } })).toBe("minute");
    expect(unit({})).toBe("month");
    expect(DEFAULT_TIME_UNIT).toBe("month");
  });

  it("never goes finer than what the column tells apart", () => {
    const day = period("2026-01-15T00:00Z", "2026-01-16T00:00Z");
    expect(unit(day, { finest: "day" })).toBe("day");
    expect(unit(day, { finest: "quarter" })).toBe("quarter");
    expect(unit({}, { finest: "year" })).toBe("year");
  });

  it("fits a relative period and a fixed one together: the rows lie in both", () => {
    const day = period("2026-01-15T00:00Z", "2026-01-16T00:00Z");
    expect(unit({ ...day, lengths: [lasting(5, "year")] })).toBe("hour");
    expect(
      unit({
        ...period("2020-01-01T00:00Z", "2027-01-01T00:00Z"),
        lengths: [lasting(1, "day")],
      }),
    ).toBe("hour");
    // How long a relative period is does not depend on what a profile read.
    const range = { min: at("2026-01-01T00:00Z"), max: at("2026-01-02T00:00Z") };
    expect(unit({ lengths: [lasting(12, "month")] }, { range })).toBe("week");
  });
});

describe("what a profile says of a column's range", () => {
  it("is known where the profile read the whole table, and not from a sample", () => {
    expect(knownRange(profile(3, 487, true))).toEqual({ min: 3, max: 487 });
    expect(knownRange(profile(3, 487))).toBeNull();
    expect(knownRange(profile(3, 487, false))).toBeNull();
    expect(knownRange(profile(null, null, true))).toBeNull();
    expect(knownRange(null)).toBeNull();
  });

  it.each<
    [string, Partial<Held>, Fingerprint | null, { min: number; max: number; known: boolean } | null]
  >([
    ["the column's own", {}, profile(3, 487, true), { min: 3, max: 487, known: true }],
    ["the filter's", { from: 0, to: 50 }, null, { min: 0, max: 50, known: true }],
    [
      "the filter's, whatever a sample held",
      { from: 0, to: 50 },
      profile(3, 9),
      { min: 0, max: 50, known: true },
    ],
    [
      "the filter's within the column's own",
      { from: 100, to: 9000 },
      profile(3, 487, true),
      { min: 100, max: 487, known: true },
    ],
    [
      "from the filter's one end to the column's",
      { from: 100 },
      profile(3, 487, true),
      { min: 100, max: 487, known: true },
    ],
    [
      "the filter's where the column has nothing in it",
      { from: 900, to: 950 },
      profile(3, 487, true),
      { min: 900, max: 950, known: true },
    ],
    ["a sample's, not known", {}, profile(3, 487), { min: 3, max: 487, known: false }],
    [
      "from the filter's one end to a sample's, not known",
      { from: 100 },
      profile(3, 487),
      { min: 100, max: 487, known: false },
    ],
    [
      "the column's own where the filter starts past all of it",
      { from: 900 },
      profile(3, 487, true),
      { min: 3, max: 487, known: true },
    ],
    [
      "the column's own where the filter holds nothing",
      { from: 50, to: 10 },
      profile(3, 487, true),
      { min: 3, max: 487, known: true },
    ],
    [
      "a sample's, not known, where the filter starts past all of it",
      { from: 900 },
      profile(3, 487),
      { min: 3, max: 487, known: false },
    ],
    [
      "what the filters say where they leave no number, and nothing is known",
      { from: 50, to: 10 },
      null,
      { min: 10, max: 50, known: true },
    ],
    ["none", {}, null, null],
    ["none with one end alone", { from: 100 }, null, null],
  ])("bins divide %s", (_, held, own, expected) => {
    expect(fittingRange({ from: null, to: null, ...held }, own)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// In a question
// ---------------------------------------------------------------------------

const auto = (time: Expr = col("created_at")) =>
  call("time-bucket", [time], { unit: AUTOMATIC_UNIT });
const count = { name: "count", expr: call("count", []) };
const byAutomatic = (stage: Stage = {}, time?: Expr) =>
  ordersQuery({ ...stage, breakouts: [{ name: "at", expr: auto(time) }], aggregations: [count] });
const between = (from: string, to: string, time: Expr = col("created_at")) =>
  call("time-range", [time, lit(from, "datetime"), lit(to, "datetime")]);
const inMarch = between("2026-03-01T00:00:00Z", "2026-04-01T00:00:00Z");

/** The metadata with `created_at` profiled as given. */
const profiled = (own: Fingerprint) =>
  metadataFrom(
    [
      {
        ...orders,
        columns: orders.columns.map((column) =>
          column.name === "created_at" ? { ...column, fingerprint: own } : column,
        ),
      },
      products,
      vendors,
      people,
    ],
    {},
  );

describe("an automatic grouping in a question", () => {
  const unitOf = (query: StructuredQuery, md = metadata, options?: ResolveOptions) => {
    const resolved = resolve(query, md, options);
    expect(resolved.diagnostics).toEqual([]);
    const last = resolved.stages.at(-1);
    return last?.outputs.find((output) => output.name === "at")?.column.unit;
  };

  it("is a query the contract accepts, whose column says the unit it takes", () => {
    const query = byAutomatic({ filters: [inMarch] });
    expect(querySchema.safeParse(query).success).toBe(true);
    const [column] = columnsOf(query, metadata);
    expect(column).toMatchObject({
      name: "at",
      displayName: "Created at: Day",
      baseType: "datetime",
      unit: "day",
    });
    const [grouping] = resolve(query, metadata).stages[0]?.breakouts ?? [];
    // The question's own words are what was asked, and it is left as it is.
    expect(grouping && exprText(grouping.expr)).toBe("Created at: Automatic");
    expect(resolve(query, metadata).query).toBe(query);
  });

  it("fits the period its own filters hold, and the default without one", () => {
    expect(unitOf(byAutomatic())).toBe("month");
    expect(unitOf(byAutomatic({ filters: [inMarch] }))).toBe("day");
    expect(
      unitOf(byAutomatic({ filters: [between("2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z")] })),
    ).toBe("hour");
  });

  it("counts on the clock and week it is given, else those the question names", () => {
    const days = byAutomatic({
      filters: [between("2026-01-01T05:00:00Z", "2026-04-11T04:00:00Z")],
    });
    expect(unitOf(days)).toBe("week");
    expect(unitOf(days, metadata, { timeZone: "America/New_York" })).toBe("day");
    expect(unitOf({ ...days, options: { timeZone: "America/New_York" } })).toBe("day");
    const weeks = byAutomatic({
      filters: [between("2026-03-01T00:00:00Z", "2028-01-30T00:00:00Z")],
    });
    expect(unitOf(weeks)).toBe("month");
    expect(unitOf(weeks, metadata, { weekStart: 0 })).toBe("week");
  });

  it("gives a date no hours, and a time already in months nothing finer", () => {
    const signedUp = (stage: Stage) => ({
      ...ordersQuery({
        ...stage,
        breakouts: [{ name: "at", expr: auto(col("signed_up")) }],
        aggregations: [count],
      }),
      source: { type: "table" as const, schema: "public", table: "people" },
    });
    const oneDay = call("time-range", [
      col("signed_up"),
      lit("2026-03-01", "date"),
      lit("2026-03-02", "date"),
    ]);
    expect(unitOf(signedUp({ filters: [oneDay] }))).toBe("day");
    const months = {
      name: "month",
      expr: call("time-bucket", [col("created_at")], { unit: "month" }),
    };
    expect(unitOf(byAutomatic({ custom: [months], filters: [inMarch] }, custom("month")))).toBe(
      "month",
    );
  });

  it("fits the column's own range where its profile read it all, never a sample's", () => {
    const [from, to] = [at("2026-01-01T00:00Z"), at("2026-02-01T00:00Z")];
    expect(unitOf(byAutomatic(), profiled(profile(from, to, true)))).toBe("day");
    expect(unitOf(byAutomatic(), profiled(profile(from, to)))).toBe("month");
    // Read through a step before it.
    const later = ordersQuery(
      { fields: [col("created_at")] },
      { breakouts: [{ name: "at", expr: auto() }], aggregations: [count] },
    );
    expect(unitOf(later, profiled(profile(from, to, true)))).toBe("day");
  });

  it("is refused anywhere but as a step's grouping: a condition or a column has one unit", () => {
    const refused = (stage: Stage) =>
      resolve(ordersQuery(stage), metadata).diagnostics.map(({ path, code }) => [path, code]);
    const start = lit("2026-03-01T00:00:00Z", "datetime");
    expect(refused({ filters: [call("=", [auto(), start])] })).toEqual([
      ["stages[0].filters[0].args[0].options", "invalid-option"],
    ]);
    expect(refused({ custom: [{ name: "c", expr: auto() }] })).toEqual([
      ["stages[0].custom[0].expr.options", "invalid-option"],
    ]);
    expect(
      refused({
        breakouts: [{ name: "at", expr: call("time-bucket", [auto()], { unit: "month" }) }],
      }),
    ).toEqual([["stages[0].breakouts[0].expr.args[0].options", "invalid-option"]]);
    expect(refused({ aggregations: [{ name: "first", expr: call("min", [auto()]) }] })).toEqual([
      ["stages[0].aggregations[0].expr.args[0].options", "invalid-option"],
    ]);
    // And a unit that is none stays one: nothing is guessed for it.
    expect(
      refused({
        breakouts: [
          { name: "at", expr: call("time-bucket", [col("created_at")], { unit: "sometimes" }) },
        ],
      }),
    ).toEqual([["stages[0].breakouts[0].expr.options", "invalid-option"]]);
  });

  it("is said to be for grouping where it is asked elsewhere, and another unit to be chosen", () => {
    const words = (expr: Expr) =>
      resolve(ordersQuery({ custom: [{ name: "c", expr }] }), metadata).diagnostics.map(
        ({ message }) => message,
      );
    const cut = (unit: string) => call("time-bucket", [col("created_at")], { unit });
    expect(words(auto())).toEqual([
      "Automatic is for grouping by a time. Choose a unit here, such as Day or Month.",
    ]);
    expect(words(cut("sometimes"))).toEqual([
      "Choose the unit of Truncate: minute, hour, day, week, month, quarter, year.",
    ]);
    expect(words(call("bin", [col("total")], { width: -5 }))).toEqual([
      "The width of Bin cannot be -5. Choose another.",
    ]);
  });

  it("is run with the unit it takes written in, and the question that asked is left as it was", () => {
    const query = byAutomatic({ filters: [inMarch] });
    const resolved = resolve(query, metadata);
    const run = withUnitsTaken(resolved);
    expect(run.stages[0]?.breakouts).toEqual([
      { name: "at", expr: call("time-bucket", [col("created_at")], { unit: "day" }) },
    ]);
    expect(query.stages[0]?.breakouts).toEqual([{ name: "at", expr: auto() }]);
    expect(columnsOf(run, metadata)).toEqual(columnsOf(query, metadata));
    const plain = ordersQuery({ aggregations: [count] });
    expect(withUnitsTaken(resolve(plain, metadata))).toBe(plain);
  });

  it("is written with the units an answer's columns say, where there is one", () => {
    const query = ordersQuery(
      { breakouts: [{ name: "at", expr: auto() }], aggregations: [count] },
      { filters: [call(">", [col("count"), lit(5)])] },
    );
    const resolved = resolve(query, metadata);
    const answered = unitsTaken(resolved, [{ name: "at", unit: "week" }, { name: "count" }]);
    expect(answered({ stage: 0, index: 0 })).toBe("week");
    expect(withUnitsTaken(resolved, answered).stages[0]?.breakouts?.[0]?.expr).toEqual(
      call("time-bucket", [col("created_at")], { unit: "week" }),
    );
    expect(unitsTaken(resolved, undefined)({ stage: 0, index: 0 })).toBeUndefined();
  });

  it("keeps two groupings of one time each to its own unit", () => {
    const query = ordersQuery({
      filters: [inMarch],
      breakouts: [
        { name: "at", expr: auto() },
        { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
      ],
      aggregations: [count],
    });
    expect(columnsOf(query, metadata).map((column) => column.unit)).toEqual([
      "day",
      "month",
      undefined,
    ]);
  });
});

describe("a number of bins in a question", () => {
  const bins = (stage: Stage, column: string, of = 10) =>
    ordersQuery({
      ...stage,
      breakouts: [{ name: "b", expr: call("bin", [col(column)], { count: of }) }],
      aggregations: [count],
    });
  const binning = (query: StructuredQuery, md = metadata, options: ResolveOptions = {}) => {
    const resolved = resolve(query, md, options);
    return {
      codes: resolved.diagnostics.map(({ code, severity }) => [code, severity]),
      binning: resolved.stages[0]?.outputs[0]?.column.binning,
    };
  };
  const upTo = (column: string, from: number, to: number) => [
    call("between", [col(column), lit(from), lit(to)]),
  ];

  it("divides the range the question's filters hold the column to", () => {
    // Nothing is known of quantity but the filter.
    expect(binning(bins({ filters: upTo("quantity", 0, 100) }, "quantity"))).toEqual({
      codes: [],
      binning: { width: 10, origin: 0 },
    });
    // A narrower part of a known range has narrower bins.
    expect(binning(bins({}, "total")).binning).toEqual({ width: 50, origin: 0 });
    expect(binning(bins({ filters: upTo("total", 0, 50) }, "total")).binning).toEqual({
      width: 5,
      origin: 0,
    });
  });

  it("means the same rows in a condition or a formula, whatever else the question asks", () => {
    // A quantity goes from 0 to 100, so ten bins of it are ten wide: the one at 50 holds 50 to 59.
    const known = metadataFrom([
      {
        ...orders,
        columns: orders.columns.map((column) =>
          column.name === "quantity" ? { ...column, fingerprint: profile(0, 100, true) } : column,
        ),
      },
    ]);
    const tens = call("bin", [col("quantity")], { count: 10 });
    const inTens = { width: 10, origin: 0 };
    const at50 = (expr: Expr) => call("=", [expr, lit(50)]);
    const narrowed = upTo("quantity", 50, 55);
    const widthOf = (expr: ResolvedExpr | undefined) =>
      expr?.kind === "call" ? expr.binning : undefined;

    const filtered = resolve(ordersQuery({ filters: [at50(tens), ...narrowed] }), known);
    const [condition] = filtered.stages[0]?.filters ?? [];
    expect(widthOf(condition?.kind === "call" ? condition.args[0] : undefined)).toEqual(inTens);

    const own = { custom: [{ name: "tens", expr: tens }], filters: narrowed };
    const formula = resolve(ordersQuery({ ...own, breakouts: [], aggregations: [] }), known);
    expect(widthOf(formula.stages[0]?.custom[0]?.expr)).toEqual(inTens);
    const byFormula = { ...own, breakouts: [{ name: "b", expr: custom("tens") }] };
    expect(binning(ordersQuery(byFormula), known).binning).toEqual(inTens);

    // So does a grouping's where anything reads it: a step after it, whatever that asks, or another
    // question. One that is only shown fits its range.
    const then = (...later: Stage[]): StructuredQuery => {
      const query = bins({ filters: narrowed }, "quantity");
      return { ...query, stages: [...query.stages, ...later] };
    };
    const b = col("b");
    expect(binning(then(), known).binning).toEqual({ width: 0.5, origin: 50 });
    expect(binning(then(), known, { asSource: true }).binning).toEqual(inTens);
    for (const later of [
      { filters: [at50(b)] },
      { filters: [call(">", [col("count"), lit(1)])] },
      { fields: [b] },
      { breakouts: [{ name: "again", expr: b }] },
      { custom: [{ name: "double", expr: call("*", [b, lit(2)]) }] },
      { aggregations: [{ name: "top", expr: call("max", [b]) }] },
      { limit: 5 },
    ] satisfies Stage[]) {
      expect([later, binning(then(later), known).binning]).toEqual([later, inTens]);
    }
    // Nothing is said of a range that would change nothing.
    const [unknown] = resolve(then({ filters: [at50(b)] }), metadata).diagnostics;
    expect(unknown?.message).toBe("The range of this column is not known: give a bin width.");
  });

  it("is written by the width it comes to for a run that cuts rows of no known range", () => {
    const query = bins({}, "total");
    const cut = withBinsTaken(resolve(query, metadata));
    expect(cut.stages[0]?.breakouts?.[0]).toEqual({
      name: "b",
      expr: call("bin", [col("total")], { width: 50, origin: 0 }),
    });
    expect(binning(cut).binning).toEqual(binning(query).binning);
    const plain = ordersQuery({ breakouts: [{ name: "at", expr: auto() }] });
    expect(withBinsTaken(resolve(plain, metadata))).toBe(plain);
  });

  it("says so where only a sample is known, and refuses where nothing is", () => {
    const sampled = metadataFrom([
      {
        ...orders,
        columns: orders.columns.map((column) =>
          column.name === "total" ? { ...column, fingerprint: profile(3, 487) } : column,
        ),
      },
    ]);
    expect(resolve(bins({}, "total"), sampled).diagnostics.map(({ message }) => message)).toEqual([
      "There may be many more than 10 bins: Novi has seen only some of this column's values. Filter it to a range for about 10.",
    ]);
    expect(binning(bins({}, "total"), sampled)).toEqual({
      codes: [["bins-may-not-fit", "warning"]],
      binning: { width: 50, origin: 0 },
    });
    expect(binning(bins({ filters: upTo("total", 0, 100) }, "total"), sampled)).toEqual({
      codes: [],
      binning: { width: 10, origin: 0 },
    });
    expect(binning(bins({}, "quantity"))).toEqual({
      codes: [["unknown-range", "error"]],
      binning: undefined,
    });
  });
});

describe("a query that asks for a number of bins", () => {
  const tens = call("bin", [col("total")], { count: 10 });

  it("does so in any of its expressions", () => {
    const at50 = call("=", [tens, lit(50)]);
    const of = (stage: Stage) => asksForBins(ordersQuery({}, stage));
    expect(of({ breakouts: [{ name: "b", expr: tens }] })).toBe(true);
    expect(of({ custom: [{ name: "b", expr: call("+", [tens, lit(1)]) }] })).toBe(true);
    expect(of({ aggregations: [{ name: "b", expr: call("max", [tens]) }] })).toBe(true);
    expect(of({ filters: [call("or", [at50, call("is-null", [col("total")])])] })).toBe(true);
    expect(of({ orderBy: [{ by: tens, direction: "asc" }] })).toBe(true);
    expect(
      of({ filters: [call("=", [call("bin", [col("total")], { width: 5 }), lit(5)])] }),
    ).toBe(false);
  });
});

describe("a question described with nothing chosen", () => {
  const tens = call("bin", [col("total")], { count: 10 });
  const asked = (breakout: Expr, own: Stage["custom"] = []) =>
    ordersQuery({ custom: own, breakouts: [{ name: "b", expr: breakout }], filters: [inMarch] });
  const first = (query: StructuredQuery, options: ResolveOptions = {}) => {
    const resolved = resolve(query, metadata, options);
    const { displayName, baseType, unit, binning } = outputColumns(resolved)[0] ?? {};
    return [displayName, baseType, unit, binning, resolved.diagnostics.length];
  };

  it("is one that leaves a unit or the width of its bins to Novi", () => {
    const leaves = (breakout: Expr, own?: Stage["custom"]) => leavesChoices(asked(breakout, own));
    expect(leaves(auto())).toBe(true);
    expect(leaves(tens)).toBe(true);
    expect(leaves(custom("tens"), [{ name: "tens", expr: tens }])).toBe(true);
    expect(leaves(call("time-bucket", [col("created_at")], { unit: "day" }))).toBe(false);
    expect(leaves(call("bin", [col("total")], { width: 10 }))).toBe(false);
    expect(leaves(col("total"))).toBe(false);
  });

  it("says what was asked, and neither a unit nor a width", () => {
    const unchosen = { unchosen: true };
    expect(first(asked(auto()))).toEqual(["Created at: Day", "datetime", "day", undefined, 0]);
    expect(first(asked(auto()), unchosen)).toEqual([
      "Created at: Automatic",
      "datetime",
      undefined,
      undefined,
      0,
    ]);
    expect(first(asked(tens))[3]).toEqual({ width: 50, origin: 0 });
    expect(first(asked(tens), unchosen)).toEqual([
      "Total: about 10 bins",
      first(asked(tens))[1],
      undefined,
      undefined,
      0,
    ]);
    // What someone chose is the question's own.
    const month = asked(call("time-bucket", [col("created_at")], { unit: "month" }));
    expect(first(month, unchosen)).toEqual(first(month));
  });

  it("takes on what another reader's resolving chose, and what that lacks is said by none", () => {
    const query = asked(auto());
    const kept = outputColumns(resolve(query, metadata, { unchosen: true }));
    const day = outputColumns(resolve(query, metadata));
    expect(withChoices(kept, day)).toEqual(day);
    expect(withChoices(day, kept)).toEqual(kept);
    expect(withChoices(day, [])[0]).not.toHaveProperty("unit");
  });
});

describe("a saved question's column", () => {
  const DEEPER = "0193a000-0000-7000-8000-0000000000ac";
  const march = ordersQuery({ filters: [inMarch] });
  const columns = columnsOf(march, metadata);
  const on = (questionId: string, stage: Stage = {}): StructuredQuery => ({
    ...byAutomatic(stage),
    source: { type: "question", questionId },
  });
  /** What is known where only these are: the unit a page may say, and the grouping's column. */
  const known = (
    query: StructuredQuery,
    questions: Record<string, Partial<QuestionInfo>>,
    tables = [orders],
  ) => {
    const md = metadataFrom(
      tables,
      Object.fromEntries(
        Object.entries(questions).map(([id, info]) => [id, { name: "Saved", columns, ...info }]),
      ),
    );
    const resolved = resolve(query, md);
    expect(resolved.diagnostics).toEqual([]);
    const grouping = query.stages[0]?.breakouts?.[0]?.expr as Expr;
    return [
      unitNow(query, { stage: 0, index: 0 }, grouping, md),
      resolved.stages[0]?.outputs[0]?.column.unit,
      resolved.stages[0]?.outputs[0]?.column.displayName,
    ];
  };
  const day = ["day", "day", "Created at: Day"];
  const month = ["month", "month", "Created at: Month"];
  const unknown = [undefined, undefined, "Created at: Automatic"];

  it("is fitted to the period its own question holds it to", () => {
    expect(known(on(QUESTION), { [QUESTION]: { query: march } })).toEqual(day);
    expect(
      known(on(QUESTION), {
        [QUESTION]: { query: { ...ordersQuery(), source: on(DEEPER).source } },
        [DEEPER]: { query: march },
      }),
    ).toEqual(day);
  });

  it("is cut no finer than the unit its question put it in", () => {
    const months = call("time-bucket", [col("created_at")], { unit: "month" });
    const byMonth = ordersQuery({ breakouts: [{ name: "at", expr: months }] });
    const oneDay = between("2026-03-01T00:00:00Z", "2026-03-02T00:00:00Z", col("at"));
    const again: StructuredQuery = {
      ...byAutomatic({ filters: [oneDay] }, col("at")),
      source: { type: "question", questionId: QUESTION },
    };
    const info = { query: byMonth, columns: columnsOf(byMonth, metadata) };
    expect(known(again, { [QUESTION]: info })[0]).toBe("month");
  });

  it("has no unit said where a question under it is not at hand, whose filters may hold it closer", () => {
    expect(known(on(QUESTION), { [QUESTION]: {} })).toEqual(unknown);
    const onDeeper = { [QUESTION]: { query: { ...ordersQuery(), source: on(DEEPER).source } } };
    expect(known(on(QUESTION), onDeeper)).toEqual(unknown);
    // Nor does a filter of one's own make it certain: it says no more than the most it may be.
    expect(known(on(QUESTION, { filters: [inMarch] }), onDeeper)).toEqual(unknown);
  });

  it("has no unit said where its table's profile would decide and is not at hand", () => {
    const all = { [QUESTION]: { query: ordersQuery() } };
    expect(known(on(QUESTION), all, [])).toEqual(unknown);
    expect(known(on(QUESTION), all)).toEqual(month);
    // A period with both its ends needs no profile.
    expect(known(on(QUESTION, { filters: [inMarch] }), all, [])).toEqual(day);
  });

  it("has no unit said over a saved question's own automatic unit as it was last known", () => {
    const own = byAutomatic();
    const questions = (remembered?: boolean) => ({
      [QUESTION]: { query: own, columns: columnsOf(own, metadata), remembered },
    });
    const query: StructuredQuery = {
      ...ordersQuery({ breakouts: [{ name: "again", expr: auto(col("at")) }] }),
      source: { type: "question", questionId: QUESTION },
    };
    expect(known(query, questions(true))[0]).toBeUndefined();
    expect(known(query, questions())[0]).toBe("month");
    // Nor where the question passes its grouping through steps of its own, or reads it from another.
    const steps: StructuredQuery = {
      ...own,
      stages: [
        ...own.stages,
        { filters: [call(">", [col("count"), lit(1)])] },
        { breakouts: [{ name: "at", expr: col("at") }] },
      ],
    };
    const reads: StructuredQuery = {
      ...ordersQuery({}),
      source: { type: "question", questionId: DEEPER },
    };
    const hours = columnsOf(own, metadata).map((column) =>
      column.unit === undefined ? column : { ...column, unit: "hour" as const },
    );
    for (const [saved, under] of [
      [steps, {}],
      [reads, { [DEEPER]: { query: own, columns: hours, remembered: true } }],
    ] as const) {
      const info = { [QUESTION]: { query: saved, columns: hours, remembered: true }, ...under };
      expect(known(query, info)[0]).toBeUndefined();
    }
  });

  it("is still resolved, and run, in the unit it can hold at most", () => {
    const md = metadataFrom([orders], { [QUESTION]: { name: "Saved", columns } });
    const resolved = resolve(on(QUESTION, { filters: [inMarch] }), md);
    expect(withUnitsTaken(resolved).stages[0]?.breakouts?.[0]?.expr).toEqual(
      call("time-bucket", [col("created_at")], { unit: "day" }),
    );
  });

  it("leaves its bins to be judged where the question runs, when its range is not at hand", () => {
    const query: StructuredQuery = {
      ...ordersQuery({
        breakouts: [{ name: "b", expr: call("bin", [col("total")], { count: 10 }) }],
      }),
      source: { type: "question", questionId: QUESTION },
    };
    const judged = (tables: (typeof orders)[], asked?: StructuredQuery) => {
      const md = metadataFrom(tables, { [QUESTION]: { name: "Saved", columns, query: asked } });
      const resolved = resolve(query, md);
      return [
        resolved.diagnostics.map(({ code }) => code),
        resolved.stages[0]?.outputs[0]?.column.binning,
      ];
    };
    expect(judged([], ordersQuery())).toEqual([[], undefined]);
    expect(judged([orders], ordersQuery())).toEqual([[], { width: 50, origin: 0 }]);
  });
});
