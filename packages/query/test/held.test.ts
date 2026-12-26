import type { Expr, Join, Query, Stage, StructuredQuery } from "@novi/core";
import { call, col, custom, lit, metadataFrom, TIME_UNITS } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type Calendar,
  describe as columnsOf,
  type Held,
  heldPeriod,
  heldRange,
  NOT_HELD,
} from "../src/index.ts";
import { DATASOURCE, metadata, orders, ordersQuery, QUESTION } from "./fixtures.ts";

const UTC: Calendar = { timeZone: "UTC", weekStart: 1 };
const created = col("created_at");
const day = (text: string) => lit(text, "date");
const moment = (text: string) => lit(text, "datetime");

/** What the last step's grouping by `expr` is held to, its times as text. */
function period(query: StructuredQuery, expr: Expr = created, calendar = UTC, md = metadata) {
  const stage = query.stages.length - 1;
  return written(heldPeriod({ query, stage, expr }, "datetime", undefined, md, calendar));
}
const written = ({ from, to, lengths }: Held) => [
  from === null ? null : new Date(from).toISOString().replace(":00.000Z", "Z"),
  to === null ? null : new Date(to).toISOString().replace(":00.000Z", "Z"),
  ...lengths.map(({ amount, unit }) => `${amount} ${unit}`),
];
const filtered = (...filters: Expr[]) => ordersQuery({ filters });
const relative = (options: Record<string, string | number | boolean>) =>
  call("time-relative", [created], { amount: 1, unit: "day", includeCurrent: false, ...options });

const JANUARY = ["2026-01-01T00:00Z", "2026-02-01T00:00Z"];

describe("the period filters hold a time to", () => {
  it.each<[string, Expr[], (string | null)[]]>([
    ["nothing", [], [null, null]],
    [
      "comparisons with days, each of them whole",
      [call(">=", [created, day("2026-01-01")]), call("<=", [created, day("2026-01-31")])],
      JANUARY,
    ],
    [
      "comparisons that leave their day out",
      [call(">", [created, day("2025-12-31")]), call("<", [created, day("2026-02-01")])],
      JANUARY,
    ],
    [
      "a comparison with its constant first",
      [call("<=", [day("2026-01-01"), created]), call(">", [day("2026-02-01"), created])],
      JANUARY,
    ],
    ["days between", [call("between", [created, day("2026-01-01"), day("2026-01-31")])], JANUARY],
    [
      "a range, its end not included",
      [call("time-range", [created, day("2026-01-01"), day("2026-02-01")])],
      JANUARY,
    ],
    [
      "one end of a range",
      [call("time-range", [created, day("2026-01-01"), lit(null)])],
      ["2026-01-01T00:00Z", null],
    ],
    [
      "one day",
      [call("=", [created, day("2026-01-05")])],
      ["2026-01-05T00:00Z", "2026-01-06T00:00Z"],
    ],
    [
      "one of some days, from the first to the last",
      [call("in", [created, day("2026-01-31"), day("2026-01-01")])],
      JANUARY,
    ],
    [
      "filters together: where they all hold",
      [
        call(">=", [created, day("2025-06-01")]),
        call("and", [
          call(">=", [created, day("2026-01-01")]),
          call("<", [created, day("2026-02-01")]),
        ]),
      ],
      JANUARY,
    ],
    [
      "one filter or another: from the first to the last",
      [
        call("or", [
          call("=", [created, day("2026-01-31")]),
          call("=", [created, day("2026-01-01")]),
        ]),
      ],
      JANUARY,
    ],
    [
      "nothing, where one of the others holds something else",
      [
        call("or", [
          call("=", [created, day("2026-01-31")]),
          call("=", [col("status"), lit("paid")]),
        ]),
      ],
      [null, null],
    ],
    [
      "nothing, where it is not something",
      [call("!=", [created, day("2026-01-01")]), call("not-null", [created])],
      [null, null],
    ],
    [
      "nothing, compared with a column or something computed",
      [
        call(">=", [created, col("note")]),
        call(">=", [created, call("now", [])]),
        call("in", [created, day("2026-01-01"), col("note")]),
      ],
      [null, null],
    ],
    [
      "nothing, for a filter on another column",
      [
        call("=", [col("signed_up", { via: ["user_id"] }), day("2026-01-01")]),
        call("=", [col("created_at", { join: "refunds" }), day("2026-01-01")]),
      ],
      [null, null],
    ],
    [
      "the months it is one of",
      [
        call("=", [
          call("time-bucket", [created], { unit: "month" }),
          moment("2026-01-01T00:00:00Z"),
        ]),
      ],
      JANUARY,
    ],
  ])("%s", (_, filters, expected) => {
    expect(period(filtered(...filters))).toEqual(expected);
  });

  it("measures a relative period, with the current unit where it is in it", () => {
    expect(period(filtered(relative({ direction: "last", amount: 30 })))).toEqual([
      null,
      null,
      "30 day",
    ]);
    const weeks = relative({ direction: "last", amount: 2, unit: "week", includeCurrent: true });
    expect(period(filtered(weeks))).toEqual([null, null, "3 week"]);
    expect(period(filtered(relative({ direction: "current", amount: 5, unit: "year" })))).toEqual([
      null,
      null,
      "1 year",
    ]);
  });

  it("measures relative periods joined by “or” from where the first begins to where the last ends", () => {
    const last = (amount: number, unit = "day", includeCurrent = false) =>
      relative({ direction: "last", amount, unit, includeCurrent });
    const next = (amount: number, unit = "day") => relative({ direction: "next", amount, unit });
    const current = (unit: string) => relative({ direction: "current", unit });
    const either = (...filters: Expr[]) => period(filtered(call("or", filters)));
    // One holds the other, whichever is written first.
    expect(either(last(7), last(30))).toEqual([null, null, "30 day"]);
    expect(either(last(30), last(7))).toEqual([null, null, "30 day"]);
    expect(either(last(7), last(30), last(3, "day", true))).toEqual([null, null, "31 day"]);
    // Either side of now, now between them.
    expect(either(last(7), next(7))).toEqual([null, null, "15 day"]);
    // In the longer unit: seven days before today reach into the month before, and are in no other.
    expect(either(last(7), current("month"))).toEqual([null, null, "2 month"]);
    expect(either(last(40), current("month"))).toEqual([null, null, "3 month"]);
    expect(either(next(2, "week"), current("year"))).toEqual([null, null, "2 year"]);
    // Two that hold together are the days both hold; none, where they hold none.
    expect(either(call("and", [last(7), last(60)]), last(30))).toEqual([null, null, "30 day"]);
    expect(either(call("and", [last(7), next(7)]), last(30))).toEqual([null, null, "30 day"]);
    const january = call("time-range", [created, day("2026-01-01"), day("2026-02-01")]);
    expect(either(call("and", [last(7), next(7)]), january)).toEqual(JANUARY);
    // A fixed period lies anywhere from now.
    expect(either(last(7), call("=", [created, day("2026-01-01")]))).toEqual([null, null]);
  });

  it("keeps as little of a filter that joins many relative periods as of a small one", () => {
    // Each of twelve alternatives is five periods at once: read pair by pair, five to the power of
    // twelve. Each alternative is its shortest, and the longest of those is the last's.
    const last = (amount: number, unit = "day") => relative({ direction: "last", amount, unit });
    const alternatives = Array.from({ length: 12 }, (_, i) =>
      call(
        "and",
        Array.from({ length: 5 }, (_, j) => last(10 * i + j + 1)),
      ),
    );
    const million = call("or", alternatives);
    expect(period(filtered(million))).toEqual([null, null, "111 day"]);
    // One of each unit is all that is ever kept, however they are joined.
    const mixed = Array.from({ length: 12 }, (_, i) =>
      call(
        "and",
        TIME_UNITS.map((unit) => last(i + 1, unit)),
      ),
    );
    const { lengths } = heldPeriod(
      { query: filtered(call("or", mixed), million), stage: 0, expr: created },
      "datetime",
      undefined,
      metadata,
      UTC,
    );
    expect(lengths.map(({ unit }) => unit).sort()).toEqual([...TIME_UNITS].sort());
  });

  it("takes comparisons that mean the same to hold the same, however their constants are written", () => {
    const hundred = ["2025-01-02T00:00Z", "2025-04-12T00:00Z"];
    const between = (of: "date" | "datetime", as: (day: string) => Expr) =>
      written(
        heldPeriod(
          {
            query: filtered(
              call(">", [created, as("2025-01-01")]),
              call("<=", [created, as("2025-04-11")]),
            ),
            stage: 0,
            expr: created,
          },
          of,
          undefined,
          metadata,
          UTC,
        ),
      );
    expect(between("date", day)).toEqual(hundred);
    // A day compared with an instant is compared with the instant's day (R4).
    expect(between("date", (text) => moment(`${text}T12:00:00Z`))).toEqual(hundred);
    expect(between("datetime", day)).toEqual(hundred);
    expect(between("datetime", (text) => moment(`${text}T12:00:00Z`))).toEqual([
      "2025-01-01T12:00:00.001Z",
      "2025-04-11T12:00:00.001Z",
    ]);
    // From the middle of a day on is that whole day too, and before it none of the day.
    const midday = moment("2025-01-01T12:00:00Z");
    const held = (fn: string) =>
      written(
        heldPeriod(
          { query: filtered(call(fn, [created, midday])), stage: 0, expr: created },
          "date",
          undefined,
          metadata,
          UTC,
        ),
      );
    expect(held(">=")).toEqual(["2025-01-01T00:00Z", null]);
    expect(held("<")).toEqual([null, "2025-01-01T00:00Z"]);
    expect(held("=")).toEqual(["2025-01-01T00:00Z", "2025-01-02T00:00Z"]);
    // From the middle of a month on, the months that start then: from the next.
    const month = call("time-bucket", [created], { unit: "month" });
    for (const from of ["2026-02-01", "2026-01-15"])
      expect(period(filtered(call(">=", [month, day(from)])))).toEqual(["2026-02-01T00:00Z", null]);
  });

  it("holds nothing more for a condition nothing meets beside another", () => {
    const month = call("time-bucket", [created], { unit: "month" });
    // No month starts on the 15th.
    const never = call("=", [month, moment("2026-01-15T00:00:00Z")]);
    const january = call("time-range", [created, day("2026-01-01"), day("2026-02-01")]);
    expect(period(filtered(call("or", [never, january])))).toEqual(JANUARY);
    expect(period(filtered(call("or", [january, never])))).toEqual(JANUARY);
    const recent = relative({ direction: "last", amount: 30 });
    expect(period(filtered(call("or", [never, recent])))).toEqual([null, null, "30 day"]);
    expect(period(filtered(call("or", [recent, never])))).toEqual([null, null, "30 day"]);
    const backwards = call("between", [created, day("2026-05-10"), day("2026-05-01")]);
    expect(period(filtered(call("or", [backwards, january])))).toEqual(JANUARY);
    expect(period(filtered(call("or", [january, backwards])))).toEqual(JANUARY);
    // From a day on and before that day: a period that ends where it starts holds no moment.
    const empty = call("and", [
      call(">=", [created, day("2020-01-01")]),
      call("<", [created, day("2020-01-01")]),
    ]);
    expect(period(filtered(call("or", [january, empty])))).toEqual(JANUARY);
    expect(period(filtered(call("or", [empty, january])))).toEqual(JANUARY);
  });

  it("reads days and weeks on the report's calendar", () => {
    const berlin: Calendar = { timeZone: "Europe/Berlin", weekStart: 0 };
    const january = filtered(call("between", [created, day("2026-01-01"), day("2026-01-31")]));
    expect(period(january, created, berlin)).toEqual(["2025-12-31T23:00Z", "2026-01-31T23:00Z"]);
    const week = filtered(
      call("=", [call("time-bucket", [created], { unit: "week" }), moment("2026-03-01T00:00:00Z")]),
    );
    expect(period(week, created, { timeZone: "UTC", weekStart: 0 })).toEqual([
      "2026-03-01T00:00Z",
      "2026-03-08T00:00Z",
    ]);
  });

  it("measures buckets by a relative period only where its units are whole buckets", () => {
    const inBuckets = (unit: string, length: string) =>
      period(
        filtered(
          call("time-relative", [call("time-bucket", [created], { unit })], {
            direction: "last",
            amount: 3,
            unit: length,
            includeCurrent: false,
          }),
        ),
      );
    expect(inBuckets("month", "year")).toEqual([null, null, "3 year"]);
    expect(inBuckets("week", "week")).toEqual([null, null, "3 week"]);
    // The months that start in three days hold up to a month of times.
    expect(inBuckets("month", "day")).toEqual([null, null]);
    expect(inBuckets("week", "month")).toEqual([null, null]);
  });

  it("reads through a column of the step's own that is the time unchanged or in buckets", () => {
    const query = ordersQuery({
      custom: [
        { name: "when", expr: created },
        { name: "month", expr: call("time-bucket", [custom("when")], { unit: "month" }) },
        { name: "later", expr: call("time-add", [created], { amount: 1, unit: "day" }) },
      ],
      filters: [call(">=", [custom("when"), day("2026-01-01")])],
    });
    expect(period(query)).toEqual(["2026-01-01T00:00Z", null]);
    expect(period(query, custom("month"))).toEqual(["2026-01-01T00:00Z", null]);
    expect(period(query, call("time-bucket", [created], { unit: "auto" }))).toEqual([
      "2026-01-01T00:00Z",
      null,
    ]);
    // A time computed from it is another one.
    expect(period(query, custom("later"))).toEqual([null, null]);
  });

  it("does not follow columns that name each other in a circle", () => {
    const query = ordersQuery({
      custom: [
        { name: "a", expr: custom("b") },
        { name: "b", expr: custom("a") },
      ],
      filters: [call("=", [custom("a"), day("2026-01-01")])],
    });
    expect(() => period(query, custom("b"))).not.toThrow();
  });
});

describe("through the steps of a question", () => {
  const january = call("time-range", [created, day("2026-01-01"), day("2026-02-01")]);
  const people = (strategy: Join["strategy"]): Join => ({
    alias: "people",
    source: { type: "table", schema: "public", table: "people" },
    strategy,
    on: call("=", [col("user_id"), col("id", { join: "people" })]),
  });

  it("reads the steps before the grouping, under the names they give the column", () => {
    expect(period(ordersQuery({ filters: [january] }, {}))).toEqual(JANUARY);
    expect(period(ordersQuery({ filters: [january] }, {}, {}))).toEqual(JANUARY);
    const renamed = ordersQuery(
      { filters: [january], custom: [{ name: "when", expr: created }] },
      {},
    );
    expect(period(renamed, col("when"))).toEqual(JANUARY);
    const grouped = ordersQuery(
      {
        filters: [january],
        breakouts: [{ name: "d", expr: call("time-bucket", [created], { unit: "day" }) }],
        aggregations: [{ name: "last", expr: call("max", [created]) }],
      },
      {},
    );
    expect(period(grouped, col("d"))).toEqual(JANUARY);
    // A summary is a column of its own.
    expect(period(grouped, col("last"))).toEqual([null, null]);
  });

  it("reads a joined column by the name the step before returns it as", () => {
    const signedUp = call(">=", [col("signed_up", { join: "people" }), day("2026-01-01")]);
    const joined: Stage = { joins: [people("left")], filters: [signedUp] };
    expect(period(ordersQuery(joined, {}), col("people__signed_up"))).toEqual([
      "2026-01-01T00:00Z",
      null,
    ]);
    // The step's own column of the same name is not it.
    expect(period(ordersQuery(joined, {}), col("signed_up"))).toEqual([null, null]);
    const listed: Stage = {
      ...joined,
      filters: [call(">=", [col("signed_up", { via: ["user_id"] }), day("2026-01-01")])],
      fields: [col("id"), col("signed_up", { via: ["user_id"] })],
    };
    expect(period(ordersQuery(listed, {}), col("user_id__signed_up"))).toEqual([
      "2026-01-01T00:00Z",
      null,
    ]);
  });

  /** What a first step's grouping named `d` is held to by the steps after it. */
  const after = (...later: Stage[]) =>
    written(
      heldPeriod(
        {
          query: ordersQuery(
            { breakouts: [{ name: "d", expr: call("time-bucket", [created], { unit: "auto" }) }] },
            ...later,
          ),
          stage: 0,
          expr: call("time-bucket", [created], { unit: "auto" }),
        },
        "datetime",
        "d",
        metadata,
        UTC,
      ),
    );
  const kept = call("time-range", [col("d"), day("2026-01-01"), day("2026-02-01")]);

  it("reads what the steps after the grouping keep of it", () => {
    expect(after({ filters: [kept] })).toEqual(JANUARY);
    expect(after({}, { filters: [kept] })).toEqual(JANUARY);
    expect(after({ joins: [people("left")], filters: [kept] })).toEqual(JANUARY);
  });

  it("stops where a later filter keeps something else than the rows shown", () => {
    // The first ten buckets are chosen before the filter.
    expect(after({ limit: 10 }, { filters: [kept] })).toEqual([null, null]);
    // These joins add rows the filter does not come from.
    expect(after({ joins: [people("right")], filters: [kept] })).toEqual([null, null]);
    expect(after({ joins: [people("full")], filters: [kept] })).toEqual([null, null]);
    // Grouped again, it is no longer that column.
    expect(
      after(
        { breakouts: [{ name: "d", expr: call("time-bucket", [col("d")], { unit: "year" }) }] },
        { filters: [kept] },
      ),
    ).toEqual([null, null]);
  });

  it("takes no period from a bucket picked by its start, and one from a day", () => {
    const start = moment("2026-01-01T00:00:00Z");
    expect(after({ filters: [call("=", [col("d"), start])] })).toEqual([null, null]);
    expect(after({ filters: [call("=", [col("d"), day("2026-01-01")])] })).toEqual([
      "2026-01-01T00:00Z",
      "2026-01-02T00:00Z",
    ]);
  });
});

describe("through a saved question", () => {
  const other = "0193a000-0000-7000-8000-0000000000ab";
  const january = call("time-range", [created, day("2026-01-01"), day("2026-02-01")]);
  const on = (questionId: string, ...stages: Stage[]): StructuredQuery => ({
    ...ordersQuery(...stages),
    source: { type: "question", questionId },
  });
  const questions = (saved: Record<string, StructuredQuery>) =>
    metadataFrom(
      [orders],
      Object.fromEntries(
        Object.entries(saved).map(([id, query]) => [
          id,
          { name: "Saved", columns: columnsOf(ordersQuery(), metadata), query },
        ]),
      ),
    );

  it("reads its filters, and those of the questions it reads", () => {
    const md = questions({ [QUESTION]: on(other), [other]: ordersQuery({ filters: [january] }) });
    expect(period(on(QUESTION, {}), created, UTC, md)).toEqual(JANUARY);
    expect(
      period(
        on(QUESTION, { filters: [call(">=", [created, day("2026-01-20")])] }),
        created,
        UTC,
        md,
      ),
    ).toEqual(["2026-01-20T00:00Z", "2026-02-01T00:00Z"]);
  });

  it("says where a question under it is not at hand", () => {
    const held = (md: ReturnType<typeof questions>) =>
      heldPeriod(
        { query: on(QUESTION, {}), stage: 0, expr: created },
        "datetime",
        undefined,
        md,
        UTC,
      );
    expect(held(questions({ [QUESTION]: on(other) })).unread).toBe(true);
    expect(held(questions({ [QUESTION]: ordersQuery() })).unread).toBeUndefined();
    // One in SQL holds its columns to nothing Novi reads.
    const query: Query = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "select created_at from orders",
      tags: [],
    };
    const inSql = metadataFrom([orders], { [QUESTION]: { name: "SQL", columns: [], query } });
    expect(held(inSql).unread).toBeUndefined();
  });

  it("ends where questions read each other in a circle", () => {
    const md = questions({ [QUESTION]: on(other), [other]: on(QUESTION) });
    expect(period(on(QUESTION, {}), created, UTC, md)).toEqual([null, null]);
  });
});

describe("the range filters hold a number to", () => {
  const total = col("total");
  const range = (...filters: Expr[]) => {
    const query = filtered(...filters);
    const { from, to } = heldRange({ query, stage: 0, expr: total }, metadata);
    return [from, to];
  };

  it("holds both ends of it", () => {
    expect(range(call("between", [total, lit(10), lit(50)]))).toEqual([10, 50]);
    expect(range(call(">", [total, lit(10)]), call("<", [total, lit(50)]))).toEqual([10, 50]);
    expect(range(call(">=", [total, lit("9007199254740993", "number")]))).toEqual([
      9007199254740992,
      null,
    ]);
    expect(range(call("=", [total, lit("ten")]))).toEqual([null, null]);
    expect(range()).toEqual([NOT_HELD.from, NOT_HELD.to]);
  });

  it("holds the one number of a range from it to it, beside another range", () => {
    const five = call("between", [total, lit(5), lit(5)]);
    const twenties = call("between", [total, lit(20), lit(30)]);
    expect(range(call("or", [five, twenties]))).toEqual([5, 30]);
    expect(range(call("or", [twenties, five]))).toEqual([5, 30]);
  });
});
