import {
  type ClickedValue,
  call,
  col,
  type Expr,
  lit,
  metadataFrom,
  type Query,
  type Stage,
  type StructuredQuery,
  type TimeUnit,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  canDrill,
  describe as columnsOf,
  type DrillOptions,
  drillChoices,
  drills,
  filterText,
  readFilterExpr,
  resolve,
} from "../src/index.ts";
import { metadata, orders, ordersQuery, QUESTION } from "./fixtures.ts";

const MARCH = Date.parse("2026-03-01T00:00:00Z");

const summary = ordersQuery({
  filters: [call("not-null", [col("created_at")])],
  breakouts: [
    { name: "created_at_month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
    { name: "category", expr: col("category", { via: ["product_id"] }) },
  ],
  aggregations: [
    { name: "sum_total", expr: call("sum", [col("total")]) },
    { name: "paid", expr: call("count-if", [call("=", [col("status"), lit("paid")])]) },
  ],
});

const valid = (query: Parameters<typeof resolve>[0] | undefined) => {
  expect(query).toBeDefined();
  expect(resolve(query as Parameters<typeof resolve>[0], metadata).diagnostics).toEqual([]);
};

describe("what can be drilled", () => {
  it("is a structured question's result, and never a native one's", () => {
    expect(canDrill(ordersQuery())).toBe(true);
    expect(canDrill({ type: "native" })).toBe(false);
  });

  it("is said for a kind of target as drills offer it", () => {
    const raw = ordersQuery();
    const twoStages = ordersQuery(
      {
        breakouts: [{ name: "total", expr: col("total") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      { custom: [{ name: "twice", expr: call("*", [col("count"), lit(2)]) }] },
    );
    const native: Query = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: raw.datasourceId,
      text: "select 1 as x",
      tags: [],
    };
    const targets: [string, Parameters<typeof drills>[0], Parameters<typeof drills>[1]][] = [
      ["a bar", summary, [{ column: "category", value: "Gadgets" }]],
      ["a bucket's range", summary, [{ column: "created_at_month", from: MARCH, to: MARCH + 1 }]],
      ["a cell", raw, [{ column: "status", value: "paid" }]],
      ["a bin of rows", raw, [{ column: "total", from: 1, to: 2 }]],
      [
        "a point of rows",
        raw,
        [
          { column: "total", value: 1 },
          { column: "id", value: 2 },
        ],
      ],
      [
        "a question with a broken sort",
        ordersQuery({ fields: [col("total")], orderBy: [{ by: col("absent"), direction: "asc" }] }),
        [{ column: "total", value: 7 }],
      ],
      ["nothing", raw, []],
      ["a column the question has not", raw, [{ column: "nope", value: 1 }]],
      ["a range from two stages", twoStages, [{ column: "twice", from: 1, to: 2 }]],
      [
        "ranges from a summary and after it",
        twoStages,
        [
          { column: "total", from: 1, to: 2 },
          { column: "twice", from: 1, to: 2 },
        ],
      ],
    ];
    for (const [name, query, clicked] of targets) {
      const offered = drills(query, clicked, metadata).length > 0;
      expect([name, canDrill(query, { clicked, metadata })]).toEqual([name, offered]);
    }
    expect(canDrill(native, { clicked: [{ column: "x", value: 1 }], metadata })).toBe(false);
  });
});

/** Everything a click can open, what an entry offers to choose from in its place. */
const choices = (
  query: StructuredQuery,
  clicked: Parameters<typeof drills>[1],
  options?: DrillOptions,
) => drills(query, clicked, metadata, options).flatMap(drillChoices);

describe("drills", () => {
  it("offer the rows behind a bar, a zoom, and breakdowns, then the filters by its values as one", () => {
    const result = drills(
      summary,
      [
        { column: "created_at_month", value: MARCH },
        { column: "category", value: "Gadgets" },
        { column: "sum_total", value: 120 },
      ],
      metadata,
    );
    expect(result.map((drill) => [drill.kind, drill.label])).toEqual([
      ["underlying", "See these Orders"],
      ["zoom", "See this month by week"],
      ["breakout", "Split by…"],
      ["filter", "Filter by this value"],
    ]);
    expect(result.at(-1)?.options?.map((option) => option.label)).toEqual([
      "Created at: Month is March 2026",
      "Created at: Month is not March 2026",
      "Created at: Month is before March 2026",
      "Created at: Month is after March 2026",
      "Product → Category is Gadgets",
      "Product → Category is not Gadgets",
      "Sum of Total is 120",
      "Sum of Total is not 120",
      "Sum of Total is less than 120",
      "Sum of Total is more than 120",
    ]);
    for (const drill of result) {
      if (drill.query) valid(drill.query);
      for (const option of drill.options ?? []) valid(option.query);
    }
  });

  it("keep a clicked number a double would change exact", () => {
    const rows = ordersQuery({ fields: [col("id"), col("total")] });
    const [id] = choices(rows, [{ column: "id", value: "9007199254740993" }]);
    expect(id?.query.stages[0]?.filters).toEqual([
      call("=", [col("id"), lit("9007199254740993", "number")]),
    ]);
    valid(id?.query);
    const [total] = choices(rows, [{ column: "total", value: "0.12345678901234567891" }]);
    expect(total?.query.stages[0]?.filters).toEqual([
      call("=", [col("total"), lit("0.12345678901234567891", "number")]),
    ]);
    // Digits a double holds stay a plain number.
    const [small] = choices(rows, [{ column: "id", value: "42" }]);
    expect(small?.query.stages[0]?.filters).toEqual([call("=", [col("id"), lit(42)])]);
  });

  it("filter a summary in a stage after it", () => {
    const [equals] = choices(summary, [{ column: "sum_total", value: 120 }]);
    expect(equals?.query.stages).toHaveLength(2);
    expect(equals?.query.stages[1]).toEqual({
      filters: [call("=", [col("sum_total"), lit(120)])],
    });
  });

  it("keep the bins shown where they filter their summary, which a step after them reads", () => {
    const bins = (filters: Expr[]) =>
      ordersQuery({
        filters,
        breakouts: [{ name: "b", expr: call("bin", [col("total")], { count: 10 }) }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      });
    const click = [{ column: "count", value: 3 }];
    const kept = (query: StructuredQuery, options?: DrillOptions) => {
      const [filter] = choices(query, click, options);
      valid(filter?.query);
      expect(filter?.query.stages[1]).toEqual({ filters: [call("=", [col("count"), lit(3)])] });
      return filter?.query.stages[0]?.breakouts?.[0]?.expr;
    };
    // Read by a step, ten bins would divide the whole of the column again, and hold other rows.
    const narrow = bins([call("between", [col("total"), lit(0), lit(50)])]);
    expect(kept(narrow)).toEqual(call("bin", [col("total")], { width: 5, origin: 0 }));
    // As the answer clicked was cut.
    const answer = columnsOf(narrow, metadata).map((column) =>
      column.name === "b" ? { ...column, binning: { width: 2, origin: 1 } } : column,
    );
    expect(kept(narrow, { answer })).toEqual(call("bin", [col("total")], { width: 2, origin: 1 }));
    // Those that divide the whole of it already stay as they are written.
    expect(kept(bins([]))).toEqual(call("bin", [col("total")], { count: 10 }));
  });

  it("show the rows behind a bar, with the conditions of conditional summaries", () => {
    const underlying = drills(
      summary,
      [
        { column: "created_at_month", value: MARCH },
        { column: "category", value: null },
        { column: "paid", value: 3 },
      ],
      metadata,
    ).find((drill) => drill.kind === "underlying");
    expect(underlying?.query?.stages).toEqual([
      {
        filters: [
          call("not-null", [col("created_at")]),
          call("=", [
            call("time-bucket", [col("created_at")], { unit: "month" }),
            lit("2026-03-01T00:00:00.000Z", "datetime"),
          ]),
          call("is-null", [col("category", { via: ["product_id"] })]),
          call("=", [col("status"), lit("paid")]),
        ],
      },
    ]);
  });

  it("zoom a time bucket into the next finer unit, and a bin into smaller bins", () => {
    const zoom = drills(summary, [{ column: "created_at_month", value: MARCH }], metadata).find(
      (drill) => drill.kind === "zoom",
    );
    const stage = zoom?.query?.stages[0];
    expect(stage?.breakouts?.[0]).toEqual({
      name: "created_at_month",
      expr: call("time-bucket", [col("created_at")], { unit: "week" }),
    });
    expect(stage?.filters?.at(-1)).toEqual(
      call("=", [
        call("time-bucket", [col("created_at")], { unit: "month" }),
        lit("2026-03-01T00:00:00.000Z", "datetime"),
      ]),
    );

    const bins = ordersQuery({
      breakouts: [{ name: "total_bins", expr: call("bin", [col("total")], { width: 50 }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const binZoom = drills(bins, [{ column: "total_bins", from: 50, to: 100 }], metadata).find(
      (d) => d.kind === "zoom",
    );
    expect(binZoom?.query?.stages[0]?.breakouts?.[0]?.expr).toEqual(
      call("bin", [col("total")], { width: 5, origin: 0 }),
    );
    expect(binZoom?.query?.stages[0]?.filters).toEqual([
      call("and", [call(">=", [col("total"), lit(50)]), call("<", [col("total"), lit(100)])]),
    ]);
    valid(binZoom?.query);
  });

  it("filter a clicked bucket by its instants where it is one span, and by itself where it is not", () => {
    const hours = ordersQuery({
      breakouts: [
        { name: "hour", expr: call("time-bucket", [col("created_at")], { unit: "hour" }) },
      ],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const behind = (from: number, to: number, timeZone?: string) =>
      drills(hours, [{ column: "hour", from, to }], metadata, { timeZone }).find(
        (drill) => drill.kind === "underlying",
      )?.query;
    // New York's two 01:00 hours of 1 November 2026 are one span.
    const once = behind(
      Date.parse("2026-11-01T05:00:00Z"),
      Date.parse("2026-11-01T07:00:00Z"),
      "America/New_York",
    );
    expect(once?.stages[0]?.filters).toEqual([
      call("time-range", [
        col("created_at"),
        lit("2026-11-01T05:00:00.000Z", "datetime"),
        lit("2026-11-01T07:00:00.000Z", "datetime"),
      ]),
    ]);
    // Chatham's clock goes back from 03:45 to 02:45 on 5 April 2026, so its 02:00
    // hour comes again after a part of its 03:00 hour: the click filters the hour.
    const twice = behind(
      Date.parse("2026-04-04T12:15:00Z"),
      Date.parse("2026-04-04T13:15:00Z"),
      "Pacific/Chatham",
    );
    const bucket = call("=", [
      call("time-bucket", [col("created_at")], { unit: "hour" }),
      lit("2026-04-04T12:15:00.000Z", "datetime"),
    ]);
    expect(twice?.stages[0]?.filters).toEqual([bucket]);
    valid(twice);
    const words = resolve(twice as Parameters<typeof resolve>[0], metadata).stages[0]?.filters[0];
    expect(words && filterText(words)).toBe("Created at: Hour is April 4, 2026 at 12:15");
    // Read in the filter editor, it is a filter of its own expression, kept whole.
    expect(readFilterExpr(bucket, "datetime")).toEqual({ kind: "custom", filter: bucket });
    // A brush that ends in that hour takes the hours from its first to its last.
    const brushed = behind(
      Date.parse("2026-04-04T10:15:00Z"),
      Date.parse("2026-04-04T13:15:00Z"),
      "Pacific/Chatham",
    );
    const hour = call("time-bucket", [col("created_at")], { unit: "hour" });
    expect(brushed?.stages[0]?.filters).toEqual([
      call("and", [
        call(">=", [hour, lit("2026-04-04T10:15:00.000Z", "datetime")]),
        call("<", [hour, lit("2026-04-04T13:15:00.000Z", "datetime")]),
      ]),
    ]);
    valid(brushed);
  });

  it("filter a clicked bucket by itself where it reaches outside the instants every engine reads in a zone", () => {
    const days = ordersQuery({
      breakouts: [{ name: "day", expr: call("time-bucket", [col("created_at")], { unit: "day" }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const behind = (from: string, to: string, timeZone: string) =>
      drills(days, [{ column: "day", from: Date.parse(from), to: Date.parse(to) }], metadata, {
        timeZone,
      }).find((drill) => drill.kind === "underlying")?.query?.stages[0]?.filters;
    const day = call("time-bucket", [col("created_at")], { unit: "day" });
    // Berlin's 1 January 1970 starts before MySQL and MariaDB read a time in a
    // zone: the rows before 00:00:01 UTC have no day there, so not this one.
    expect(behind("1969-12-31T23:00:00Z", "1970-01-01T23:00:00Z", "Europe/Berlin")).toEqual([
      call("=", [day, lit("1969-12-31T23:00:00.000Z", "datetime")]),
    ]);
    // Inside that span, and in UTC, which no engine converts, the instants.
    for (const [from, to, zone] of [
      ["1970-01-01T23:00:00Z", "1970-01-02T23:00:00Z", "Europe/Berlin"],
      ["1970-01-01T00:00:00Z", "1970-01-02T00:00:00Z", "UTC"],
    ] as const) {
      expect(behind(from, to, zone)).toEqual([
        call("time-range", [
          col("created_at"),
          lit(new Date(from).toISOString(), "datetime"),
          lit(new Date(to).toISOString(), "datetime"),
        ]),
      ]);
    }
  });

  it("filter a range of several buckets by them all where it is not a range of instants every engine reads", () => {
    const hour = call("time-bucket", [col("created_at")], { unit: "hour" });
    const hours = ordersQuery({
      breakouts: [{ name: "hour", expr: hour }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const behind = (from: string, to: string, timeZone: string) =>
      drills(hours, [{ column: "hour", from: Date.parse(from), to: Date.parse(to) }], metadata, {
        timeZone,
      }).find((drill) => drill.kind === "underlying")?.query;
    const between = (from: string, to: string) => [
      call("and", [
        call(">=", [hour, lit(from, "datetime")]),
        call("<", [hour, lit(to, "datetime")]),
      ]),
    ];
    // A day of hours that starts before every engine reads Berlin's clock.
    const [start, end] = ["1969-12-31T23:00:00.000Z", "1970-01-01T23:00:00.000Z"];
    const early = behind(start, end, "Europe/Berlin");
    expect(early?.stages[0]?.filters).toEqual(between(start, end));
    valid(early);
    // St. John's clocks went back from 00:01 to 23:01 on November 7, 2010: the day before
    // ends across the change, where the readings of its last hour come twice.
    const [sixth, seventh] = ["2010-11-06T02:30:00.000Z", "2010-11-07T02:30:00.000Z"];
    const back = behind(sixth, seventh, "America/St_Johns");
    expect(back?.stages[0]?.filters).toEqual(between(sixth, seventh));
    // What it zooms into is named as several.
    expect(
      drills(hours, [{ column: "hour", from: Date.parse(start), to: Date.parse(end) }], metadata, {
        timeZone: "Europe/Berlin",
      }).find((drill) => drill.kind === "zoom")?.label,
    ).toBe("See these hours by minute");
    // A day of hours away from both is the instants of the day.
    expect(
      behind("2026-03-07T23:00:00Z", "2026-03-08T23:00:00Z", "Europe/Berlin")?.stages[0]?.filters,
    ).toEqual([
      call("time-range", [
        col("created_at"),
        lit("2026-03-07T23:00:00.000Z", "datetime"),
        lit("2026-03-08T23:00:00.000Z", "datetime"),
      ]),
    ]);
  });

  it("narrow the question's own range to a clicked bucket written as a range, and keep it beside one written as the bucket", () => {
    const winter = call("time-range", [
      col("created_at"),
      lit("1969-12-01T00:00:00.000Z", "datetime"),
      lit("1970-02-01T00:00:00.000Z", "datetime"),
    ]);
    const days = ordersQuery({
      filters: [winter],
      breakouts: [{ name: "day", expr: call("time-bucket", [col("created_at")], { unit: "day" }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const behind = (from: string, to: string) =>
      drills(days, [{ column: "day", from: Date.parse(from), to: Date.parse(to) }], metadata, {
        timeZone: "Europe/Berlin",
      }).find((drill) => drill.kind === "underlying")?.query?.stages[0]?.filters;
    // Inside the span every engine reads in a zone: the day's range, in the wider one's place.
    expect(behind("1970-01-01T23:00:00Z", "1970-01-02T23:00:00Z")).toEqual([
      call("time-range", [
        col("created_at"),
        lit("1970-01-01T23:00:00.000Z", "datetime"),
        lit("1970-01-02T23:00:00.000Z", "datetime"),
      ]),
    ]);
    // Reaching before it, the day is compared itself: not a range, so the question's range stays.
    const day = call("time-bucket", [col("created_at")], { unit: "day" });
    expect(behind("1969-12-31T23:00:00Z", "1970-01-01T23:00:00Z")).toEqual([
      winter,
      call("=", [day, lit("1969-12-31T23:00:00.000Z", "datetime")]),
    ]);
  });

  it("filter a clicked bin by its range where that range is exactly its numbers, and by itself where not", () => {
    const behind = (query: StructuredQuery, from: number | string) =>
      drills(query, [{ column: "b", from, to: 0 }], metadata).find(
        (drill) => drill.kind === "underlying",
      )?.query;
    const count = { name: "count", expr: call("count", []) };
    // Whole numbers: exact edges, as digits where a double would change them.
    const tens = call("bin", [col("quantity")], { width: 10, origin: -10 });
    const quantities = ordersQuery({
      breakouts: [{ name: "b", expr: tens }],
      aggregations: [count],
    });
    const near = behind(quantities, "9223372036854775790");
    expect(near?.stages[0]?.filters).toEqual([
      call("and", [
        call(">=", [col("quantity"), lit("9223372036854775790", "number")]),
        call("<", [col("quantity"), lit("9223372036854775800", "number")]),
      ]),
    ]);
    valid(near);
    // The last bin ends past 64 bits: the bin itself.
    const last = behind(quantities, "9223372036854775800");
    expect(last?.stages[0]?.filters).toEqual([
      call("=", [tens, lit("9223372036854775800", "number")]),
    ]);
    valid(last);
    // Doubles: a range where edges are exact, the bin where they round together.
    const ones = call("bin", [col("price")], { width: 1, origin: 0 });
    const prices: StructuredQuery = {
      ...ordersQuery({ breakouts: [{ name: "b", expr: ones }], aggregations: [count] }),
      source: { type: "table", schema: "public", table: "products" },
    };
    expect(behind(prices, 5)?.stages[0]?.filters).toEqual([
      call("and", [call(">=", [col("price"), lit(5)]), call("<", [col("price"), lit(6)])]),
    ]);
    const far = behind(prices, 1e16);
    expect(far?.stages[0]?.filters).toEqual([call("=", [ones, lit(1e16)])]);
    valid(far);
  });

  it("break a summary down by other columns, filtered to the click", () => {
    const breakout = drills(summary, [{ column: "category", value: "Gadgets" }], metadata).find(
      (drill) => drill.kind === "breakout",
    );
    const labels = breakout?.options?.map((option) => option.label) ?? [];
    expect(labels).toContain("Status");
    expect(labels).toContain("User → Name");
    expect(labels).not.toContain("Product → Category");
    expect(labels).not.toContain("ID");
    const byStatus = breakout?.options?.find((option) => option.label === "Status");
    expect(byStatus?.query.stages[0]?.breakouts).toEqual([{ name: "status", expr: col("status") }]);
    expect(byStatus?.query.stages[0]?.filters?.at(-1)).toEqual(
      call("=", [col("category", { via: ["product_id"] }), lit("Gadgets")]),
    );
  });

  it("follow columns through later stages back to the summary that made them", () => {
    const query = ordersQuery(
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      { filters: [call(">", [col("count"), lit(1)])] },
    );
    const result = drills(query, [{ column: "status", value: "paid" }], metadata);
    const underlying = result.find((drill) => drill.kind === "underlying");
    expect(underlying?.query?.stages).toEqual([
      { filters: [call("=", [col("status"), lit("paid")])] },
    ]);
    const filter = result.find((drill) => drill.kind === "filter")?.options?.[0];
    expect(filter?.query.stages[0]?.filters).toEqual([call("=", [col("status"), lit("paid")])]);
  });

  it("filter rows of an unsummarized question by a cell", () => {
    const cell = [{ column: "status", value: "paid" }];
    const [filter, ...others] = drills(ordersQuery(), cell, metadata);
    expect(others).toEqual([]);
    expect(filter?.options?.map((option) => option.label)).toEqual([
      "Status is paid",
      "Status is not paid",
    ]);
  });

  it("say the one comparison there is by its own words", () => {
    const cell = [{ column: "status", value: "paid" }];
    // An engine that tells values equal and not unequal.
    const supports = new Set(["="]);
    expect(
      drills(ordersQuery(), cell, metadata, { supports }).map(({ kind, label, options, query }) => [
        kind,
        label,
        options,
        query?.stages[0]?.filters,
      ]),
    ).toEqual([["filter", "Status is paid", undefined, [call("=", [col("status"), lit("paid")])]]]);
  });

  it("show the rows behind a bin a chart made of a grouping's numbers, its last bin holding its end", () => {
    const byTotal = ordersQuery({
      breakouts: [{ name: "total", expr: col("total") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const behind = (clicked: Parameters<typeof drills>[1][number]) =>
      drills(byTotal, [clicked], metadata).find((drill) => drill.kind === "underlying")?.query
        ?.stages[0]?.filters;
    expect(behind({ column: "total", from: 4, to: 4.5 })).toEqual([
      call("and", [call(">=", [col("total"), lit(4)]), call("<", [col("total"), lit(4.5)])]),
    ]);
    expect(behind({ column: "total", from: 4.5, to: 5, closed: true })).toEqual([
      call("and", [call(">=", [col("total"), lit(4.5)]), call("<=", [col("total"), lit(5)])]),
    ]);
  });

  it("show the rows a bin a chart made of unsummarized numbers stands for, its last bin holding its end", () => {
    const rows = ordersQuery({ filters: [call(">", [col("total"), lit(0)])] });
    const these = (clicked: Parameters<typeof drills>[1]) =>
      drills(rows, clicked, metadata).filter((drill) => drill.kind === "underlying");
    const [bin] = these([{ column: "total", from: 4, to: 4.5 }]);
    expect(bin?.label).toBe("See these Orders");
    expect(bin?.query?.stages).toEqual([
      {
        filters: [
          call(">", [col("total"), lit(0)]),
          call("and", [call(">=", [col("total"), lit(4)]), call("<", [col("total"), lit(4.5)])]),
        ],
      },
    ]);
    valid(bin?.query);
    const [last] = these([{ column: "total", from: 4.5, to: 5, closed: true }]);
    expect(last?.query?.stages[0]?.filters?.at(-1)).toEqual(
      call("and", [call(">=", [col("total"), lit(4.5)]), call("<=", [col("total"), lit(5)])]),
    );
    // Values 0 to 4 in two bins: each offers its rows, the second its end.
    const [low] = these([{ column: "total", from: 0, to: 2 }]);
    const [high] = these([{ column: "total", from: 2, to: 4, closed: true }]);
    expect([
      low?.query?.stages[0]?.filters?.at(-1),
      high?.query?.stages[0]?.filters?.at(-1),
    ]).toEqual([
      call("and", [call(">=", [col("total"), lit(0)]), call("<", [col("total"), lit(2)])]),
      call("and", [call(">=", [col("total"), lit(2)]), call("<=", [col("total"), lit(4)])]),
    ]);
    // A brushed range of instants is the rows inside it.
    const [brushed] = these([
      { column: "created_at", from: "2026-03-01T00:00:00Z", to: "2026-04-01T00:00:00Z" },
    ]);
    valid(brushed?.query);
  });

  it("show the rows a point of unsummarized rows stands for, where no one filter says them", () => {
    const rows = ordersQuery();
    const point = drills(
      rows,
      [
        { column: "total", value: 12 },
        { column: "status", value: "paid" },
      ],
      metadata,
    );
    expect(point.find((drill) => drill.kind === "underlying")?.query?.stages).toEqual([
      {
        filters: [call("=", [col("total"), lit(12)]), call("=", [col("status"), lit("paid")])],
      },
    ]);
    // One value is said by its filter.
    const cell = drills(rows, [{ column: "status", value: "paid" }], metadata);
    expect(cell.map((drill) => drill.kind)).toEqual(["filter"]);
  });

  it("filter the rows a click stands for after a limit that chose them", () => {
    const first = ordersQuery({ orderBy: [{ by: col("id"), direction: "asc" }], limit: 10 });
    const [bin] = drills(first, [{ column: "total", from: 4, to: 5, closed: true }], metadata);
    expect(bin?.kind).toBe("underlying");
    expect(bin?.query?.stages).toEqual([
      ...first.stages,
      {
        filters: [
          call("and", [call(">=", [col("total"), lit(4)]), call("<=", [col("total"), lit(5)])]),
        ],
      },
    ]);
    valid(bin?.query);
  });

  describe("on a number of several groups", () => {
    const HOUR = 3_600_000;
    const NINE = Date.parse("2026-03-08T09:00:00Z");
    const hours = (more: Partial<Stage> = {}, ...later: Stage[]) =>
      ordersQuery(
        {
          breakouts: [
            { name: "hour", expr: call("time-bucket", [col("created_at")], { unit: "hour" }) },
          ],
          aggregations: [{ name: "sum", expr: call("sum", [col("total")]) }],
          ...more,
        },
        ...later,
      );
    const hour = (at: number) => [{ column: "hour", from: at, to: at + HOUR }];
    const day = {
      column: "hour",
      from: Date.parse("2026-03-08T00:00:00Z"),
      to: Date.parse("2026-03-09T00:00:00Z"),
    };
    const kinds = (query: StructuredQuery, clicked: readonly ClickedValue[]) =>
      drills(query, clicked, metadata).map((drill) => drill.kind);
    const rowsOf = (query: StructuredQuery, clicked: readonly ClickedValue[]) => {
      const found = drills(query, clicked, metadata).find((drill) => drill.kind === "underlying");
      if (found?.query) valid(found.query);
      return found?.query?.stages[0]?.filters?.map((filter) => {
        const [last] = resolve({ ...query, stages: [{ filters: [filter] }] }, metadata).stages;
        const [only] = last?.filters ?? [];
        return only && filterText(only);
      });
    };
    const top = {
      orderBy: [{ by: { type: "output" as const, name: "sum" }, direction: "desc" as const }],
      limit: 3,
    };

    it("show all the rows the click names where the question shows every group", () => {
      const of = [hour(NINE), hour(NINE + HOUR)];
      expect(rowsOf(hours(), [day, { column: "sum", of, whole: true }])).toEqual([
        "Created at is on March 8, 2026",
      ]);
      // Of a cut result, or where a chart leaves some out: the groups alone.
      expect(rowsOf(hours(), [day, { column: "sum", of }])).toEqual([
        "Created at is from March 8, 2026 at 09:00 up to March 8, 2026 at 11:00",
      ]);
    });

    it("show the rows of its groups alone where a limit or a later filter kept them", () => {
      const of = [hour(NINE + 5 * HOUR), hour(NINE), hour(NINE + HOUR)];
      const number = { column: "sum", of, whole: true as const };
      const spans =
        "Created at is from March 8, 2026 at 09:00 up to March 8, 2026 at 11:00 or Created at is from March 8, 2026 at 14:00 up to March 8, 2026 at 15:00";
      for (const query of [
        hours(top),
        hours({}, { limit: 3 }),
        hours({}, { filters: [call(">", [col("sum"), lit(5)])] }),
      ]) {
        expect(rowsOf(query, [day, number])).toEqual([spans]);
        // Finer or split, they are the same rows'.
        expect(kinds(query, [day, number])).toEqual(["underlying", "zoom", "breakout"]);
        // One hour of the day, which the day does not say.
        const one = { column: "sum", value: 7, of: [hour(NINE)], whole: true as const };
        expect(rowsOf(query, [day, one])).toEqual([
          "Created at is from March 8, 2026 at 09:00 up to March 8, 2026 at 10:00",
        ]);
      }
    });

    it("name what their groups share once, and what sets them apart as a list", () => {
      const query = ordersQuery({
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "category", expr: col("category", { via: ["product_id"] }) },
        ],
        aggregations: [{ name: "sum", expr: call("sum", [col("total")]) }],
        ...top,
      });
      const group = (status: string | null, category: string | null) => [
        { column: "status", value: status },
        { column: "category", value: category },
      ];
      const paid = { column: "status", value: "paid" };
      const of = [group("paid", "Toys"), group("paid", null), group("paid", "Garden")];
      expect(rowsOf(query, [paid, { column: "sum", of, whole: true }])).toEqual([
        "Status is paid",
        "Product → Category is Toys or Garden or Product → Category is missing",
      ]);
      // Apart in both: each by itself, so no pair is taken that is not theirs.
      const both = [group("paid", "Toys"), group("open", "Garden")];
      expect(rowsOf(query, [{ column: "sum", of: both }])).toEqual([
        "(Status is paid and Product → Category is Toys) or (Status is open and Product → Category is Garden)",
      ]);
    });

    it("offer no rows where the click does not say which groups they are", () => {
      const names = (query: StructuredQuery, clicked: ClickedValue[]) =>
        kinds(query, clicked).filter((kind) => kind !== "filter");
      // Groups not said, said in part, or too many to name.
      expect(names(hours(top), [day, { column: "sum", of: [], whole: true }])).toEqual([]);
      expect(names(hours(), [day, { column: "sum", of: [] }])).toEqual([]);
      expect(names(hours(top), [day, { column: "sum", of: [[]] }])).toEqual([]);
      const many = Array.from({ length: 101 }, (_, index) => hour(NINE + 2 * index * HOUR));
      expect(names(hours(top), [{ column: "sum", of: many }])).toEqual([]);
      // A number with a grouping of its own that nothing names.
      expect(
        names(summary, [
          { column: "category", value: "Toys" },
          { column: "sum_total", value: 7 },
        ]),
      ).toEqual([]);
      // A day named for the number of one of its hours.
      expect(names(hours(), [day, { column: "sum", value: 7 }])).toEqual([]);
      // Rows of no groups, of which others hold the same values.
      const rows = ordersQuery();
      const range = { column: "created_at", from: day.from, to: day.to };
      expect(kinds(rows, [range, { column: "total", of: [], whole: true }])).toEqual([
        "underlying",
      ]);
      expect(kinds(rows, [range, { column: "total", of: [] }])).toEqual([]);
    });

    it("show rows of no groups by the numbers they hold, where the click lists them", () => {
      const paid = { column: "status", value: "paid" };
      const number = (...values: (number | string)[]) => ({
        column: "total",
        of: values.map((value) => [{ column: "total", value }]),
      });
      const behind = (query: StructuredQuery, clicked: readonly ClickedValue[]) => {
        const found = drills(query, clicked, metadata).find((drill) => drill.kind === "underlying");
        if (found?.query) valid(found.query);
        return found?.query?.stages;
      };
      const among = [
        call("=", [col("status"), lit("paid")]),
        call("in", [col("total"), lit(4), lit(7)]),
      ];
      // A filter by the value alone would show others.
      expect(behind(ordersQuery(), [paid, number(4, 7)])).toEqual([{ filters: among }]);
      // After a limit that chose the rows.
      const first = ordersQuery({ orderBy: [{ by: col("id"), direction: "asc" }], limit: 10 });
      expect(behind(first, [paid, number(4, 7)])).toEqual([...first.stages, { filters: among }]);
      // One number, held by two rows; and a number of no value beside it.
      expect(behind(first, [number(4)])?.at(-1)).toEqual({
        filters: [call("=", [col("total"), lit(4)])],
      });
      // More of them than a question names.
      const many = Array.from({ length: 101 }, (_, index) => index);
      expect(behind(first, [paid, number(...many)])).toBeUndefined();
    });

    it("keep to the rows the number counts by its own condition, wherever it is worked out", () => {
      const paid = call("=", [col("status"), lit("paid")]);
      const open = call("=", [col("status"), lit("open")]);
      const sumIf = (when: Expr) => call("sum-if", [col("total"), when]);
      const conditional = (expr: Expr, ...later: Stage[]) =>
        hours({ aggregations: [{ name: "sum", expr }] }, ...later);
      const all = { column: "sum", of: [hour(NINE)], whole: true as const };
      expect(rowsOf(conditional(sumIf(paid)), [day, all])?.at(-1)).toBe("Status is paid");
      // Of two sums, the rows of either; of one that counts every row, every row.
      expect(rowsOf(conditional(call("-", [sumIf(paid), sumIf(open)])), [day, all])?.at(-1)).toBe(
        "Status is paid or Status is open",
      );
      expect(
        rowsOf(conditional(call("/", [sumIf(paid), call("count", [])])), [day, all]),
      ).toHaveLength(1);
      // Worked out in a later stage from the conditional sum.
      const later = conditional(sumIf(paid), {
        custom: [{ name: "twice", expr: call("*", [col("sum"), lit(2)]) }],
      });
      expect(rowsOf(later, [day, { ...all, column: "twice" }])?.at(-1)).toBe("Status is paid");
    });
  });

  it("show the rows of a range given in digits, of whole numbers and of decimals", () => {
    const rows = ordersQuery();
    const range = (column: string, from: number | string, to: number | string) => {
      const [found] = drills(rows, [{ column, from, to }], metadata);
      expect(found?.label).toBe("See these Orders");
      valid(found?.query);
      return found?.query?.stages[0]?.filters;
    };
    const exact = (text: string) => lit(text, "number");
    expect(range("id", "9007199254740993", "9007199254740995")).toEqual([
      call("and", [
        call(">=", [col("id"), exact("9007199254740993")]),
        call("<", [col("id"), exact("9007199254740995")]),
      ]),
    ]);
    expect(range("total", "0.12345678901234567891", "0.12345678901234567893")).toEqual([
      call("and", [
        call(">=", [col("total"), exact("0.12345678901234567891")]),
        call("<", [col("total"), exact("0.12345678901234567893")]),
      ]),
    ]);
    // Digits a double holds are the number they are.
    expect(range("id", "1", 2)).toEqual([
      call("and", [call(">=", [col("id"), lit(1)]), call("<", [col("id"), lit(2)])]),
    ]);
  });

  it("offer what still applies on a partly broken question", () => {
    // Before, any error in the question meant no drills at all.
    const broken = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "sum_gone", expr: call("sum", [col("gone")]) }],
    });
    const result = drills(broken, [{ column: "status", value: "paid" }], metadata);
    expect(result.map((drill) => drill.kind)).toEqual(["underlying"]);
    expect(result[0]?.query?.stages).toEqual([
      { filters: [call("=", [col("status"), lit("paid")])] },
    ]);
  });

  it("offer nothing for a time that is not on the calendar", () => {
    const result = drills(summary, [{ column: "created_at_month", value: 1e20 }], metadata);
    expect(result).toEqual([]);
  });

  it("offer nothing for a broken question or an unknown column", () => {
    expect(
      drills(
        ordersQuery({ filters: [call("=", [col("gone"), lit(1)])] }),
        [{ column: "id", value: 1 }],
        metadata,
      ),
    ).toEqual([]);
    expect(drills(summary, [{ column: "nope", value: 1 }], metadata)).toEqual([]);
  });
});

describe("a click on a grouping that leaves its unit to Novi", () => {
  const automatic = call("time-bucket", [col("created_at")], { unit: "auto" });
  const over = (from: string, to: string) =>
    ordersQuery({
      filters: [
        call("time-range", [col("created_at"), lit(from, "datetime"), lit(to, "datetime")]),
      ],
      breakouts: [{ name: "at", expr: automatic }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
  const twoYears = over("2025-01-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z");
  const march = {
    column: "at",
    from: MARCH,
    to: Date.parse("2026-04-01T00:00:00Z"),
  };
  const marchAlone = call("time-range", [
    col("created_at"),
    lit("2026-03-01T00:00:00.000Z", "datetime"),
    lit("2026-04-01T00:00:00.000Z", "datetime"),
  ]);
  /** The columns of an answer whose grouping came to `unit`. */
  const answered = (query: StructuredQuery, unit: TimeUnit) =>
    columnsOf(query, metadata).map((column) =>
      column.name === "at" ? { ...column, unit } : column,
    );

  it("filters the bucket that was drawn, and zooms by leaving the unit to Novi again", () => {
    const found = drills(twoYears, [march], metadata);
    expect(found.find((drill) => drill.kind === "underlying")?.query?.stages).toEqual([
      { filters: [marchAlone] },
    ]);
    const zoom = found.find((drill) => drill.kind === "zoom");
    expect(zoom?.label).toBe("See this month by day");
    expect(zoom?.query?.stages[0]).toMatchObject({
      filters: [marchAlone],
      breakouts: [{ name: "at", expr: automatic }],
    });
    valid(zoom?.query);
  });

  it("reads the unit from the clicked answer, not from what the question takes now", () => {
    // Three weeks of days are shown; the question has since been held to two years.
    const day = { column: "at", from: MARCH, to: MARCH + 86_400_000 };
    const found = drills(twoYears, [day], metadata, { answer: answered(twoYears, "day") });
    expect(found.find((drill) => drill.kind === "zoom")?.label).toBe("See this day by hour");
    const is = choices(twoYears, [{ column: "at", value: MARCH }], {
      answer: answered(twoYears, "quarter"),
    }).find(({ label }) => label.includes(" is "));
    // The filter names the unit: it stays the same bucket whatever period is shown later.
    expect(is?.query?.stages[0]?.filters?.at(-1)).toEqual(
      call("=", [
        call("time-bucket", [col("created_at")], { unit: "quarter" }),
        lit("2026-03-01T00:00:00.000Z", "datetime"),
      ]),
    );
    expect(is?.query?.stages[0]?.breakouts?.[0]?.expr).toEqual(automatic);
    valid(is?.query);
  });

  it("filters exactly the hour that was drawn, across a change of the clock", () => {
    const timeZone = "America/New_York";
    const night = over("2026-10-31T04:00:00.000Z", "2026-11-02T05:00:00.000Z");
    // The 01:00 hour New York's clocks show twice.
    const hour = {
      column: "at",
      from: Date.parse("2026-11-01T05:00:00Z"),
      to: Date.parse("2026-11-01T07:00:00Z"),
    };
    const options = { timeZone, answer: answered(night, "hour") };
    const found = drills(night, [hour], metadata, options);
    expect(found.find((drill) => drill.kind === "underlying")?.query?.stages[0]?.filters).toEqual([
      call("time-range", [
        col("created_at"),
        lit("2026-11-01T05:00:00.000Z", "datetime"),
        lit("2026-11-01T07:00:00.000Z", "datetime"),
      ]),
    ]);
  });

  it("offers no zoom where the bucket cannot be shown in finer ones", () => {
    const signedUp = call("time-bucket", [col("signed_up")], { unit: "auto" });
    const people: StructuredQuery = {
      ...ordersQuery({
        filters: [
          call("time-range", [
            col("signed_up"),
            lit("2026-03-01", "date"),
            lit("2026-04-01", "date"),
          ]),
        ],
        breakouts: [{ name: "at", expr: signedUp }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      }),
      source: { type: "table", schema: "public", table: "people" },
    };
    const day = { column: "at", from: MARCH, to: MARCH + 86_400_000 };
    const kinds = drills(people, [day], metadata).map((drill) => drill.kind);
    expect(kinds).toContain("underlying");
    expect(kinds).not.toContain("zoom");
  });

  it("names no unit to zoom into where a question under it is not at hand", () => {
    const columns = columnsOf(ordersQuery(), metadata);
    const under: StructuredQuery = {
      ...twoYears,
      source: { type: "question", questionId: QUESTION },
    };
    const zoom = (query?: StructuredQuery) => {
      const md = metadataFrom([orders], { [QUESTION]: { name: "Saved", columns, query } });
      const answer = answered(twoYears, "month");
      return drills(under, [march], md, { answer }).find((drill) => drill.kind === "zoom")?.label;
    };
    // Its filters may hold the month closer, and the zoom come to hours.
    expect(zoom()).toBe("See this month in smaller parts");
    expect(zoom(ordersQuery())).toBe("See this month by day");
  });

  it("splits a summary by a time in the unit that fits", () => {
    const byStatus = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const options = drills(byStatus, [{ column: "status", value: "paid" }], metadata).find(
      (drill) => drill.kind === "breakout",
    )?.options;
    expect(
      options?.find((option) => option.label === "Created at")?.query.stages[0]?.breakouts,
    ).toEqual([{ name: "created_at_auto", expr: automatic }]);
  });
});

describe("a click on a number of bins", () => {
  it("filters the bin that was drawn, however wide the question's bins would be now", () => {
    const bins = ordersQuery({
      breakouts: [{ name: "b", expr: call("bin", [col("total")], { count: 10 }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    // Drawn while a filter held the numbers to 0 to 100.
    const answer = columnsOf(bins, metadata).map((column) =>
      column.name === "b" ? { ...column, binning: { width: 10, origin: 0 } } : column,
    );
    const [is] = drills(bins, [{ column: "b", value: 20 }], metadata, { answer });
    expect(is?.query?.stages[0]?.filters).toEqual([
      call("=", [call("bin", [col("total")], { width: 10, origin: 0 }), lit(20)]),
    ]);
    valid(is?.query);
    const underlying = drills(bins, [{ column: "b", from: 20, to: 30 }], metadata, { answer }).find(
      (drill) => drill.kind === "underlying",
    );
    expect(underlying?.query?.stages).toEqual([
      {
        filters: [
          call("and", [call(">=", [col("total"), lit(20)]), call("<", [col("total"), lit(30)])]),
        ],
      },
    ]);
  });
});
