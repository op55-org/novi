import type { Parameter, StructuredQuery } from "@novi/core";
import { call, col, custom, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  applyParameters,
  buildFilter,
  filterTargets,
  parameterFilter,
  resolve,
  resolveRelativeTimes,
} from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery } from "./fixtures.ts";

const parameter = (extra: Partial<Parameter> & Pick<Parameter, "type">): Parameter => ({
  id: "p1",
  name: "Filter",
  slug: "filter",
  ...extra,
});

describe("filterTargets", () => {
  it("lists the columns a parameter fits, stage by stage, with their fields", () => {
    const query = ordersQuery(
      {
        breakouts: [
          {
            name: "created_at_month",
            expr: call("time-bucket", [col("created_at")], { unit: "month" }),
          },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      {},
    );
    const dates = filterTargets(query, metadata, "date-range");
    expect(
      dates.map((target) => [target.stage, target.label, target.field?.table, target.field?.via]),
    ).toEqual([
      [0, "Created at", "orders", undefined],
      [0, "User → Signed up", "people", ["user_id"]],
      [1, "Created at: Month", "orders", undefined],
    ]);
    const text = filterTargets(query, metadata, "text").filter((target) => target.stage === 0);
    expect(text.map((target) => target.label)).toEqual([
      "Status",
      "Note",
      "Product → Title",
      "Product → Category",
      "User → Name",
      "User → Email",
    ]);
    expect(filterTargets(query, metadata).length).toBeGreaterThan(text.length);
  });
});

describe("parameterFilter", () => {
  const column = col("status");
  it("makes filters for text and numbers", () => {
    expect(parameterFilter(parameter({ type: "text" }), column, "paid")).toEqual(
      call("=", [column, lit("paid")]),
    );
    expect(
      parameterFilter(parameter({ type: "text", multiple: true }), column, ["paid", "pending"]),
    ).toEqual(call("in", [column, lit("paid"), lit("pending")]));
    expect(
      parameterFilter(parameter({ type: "text", operator: "not-equals", multiple: true }), column, [
        "a",
        "b",
      ]),
    ).toEqual(call("not-in", [column, lit("a"), lit("b")]));
    expect(
      parameterFilter(parameter({ type: "text", operator: "contains", multiple: true }), column, [
        "a",
        "b",
      ]),
    ).toEqual(
      call("or", [call("contains", [column, lit("a")]), call("contains", [column, lit("b")])]),
    );
    expect(
      parameterFilter(parameter({ type: "number", operator: "between" }), col("total"), [1, "10"]),
    ).toEqual(call("between", [col("total"), lit(1), lit(10)]));
    expect(parameterFilter(parameter({ type: "number" }), col("total"), "abc")).toEqual({
      error: "Expected a number.",
    });
    expect(parameterFilter(parameter({ type: "boolean" }), col("active"), "true")).toEqual(
      call("=", [col("active"), lit(true)]),
    );
  });

  it("refuses several values for a parameter that takes one", () => {
    // Before, `multiple` was ignored and a list became "is one of".
    expect(parameterFilter(parameter({ type: "text" }), column, ["paid", "pending"])).toEqual({
      error: "Expected one value, not several.",
    });
    expect(
      parameterFilter(
        parameter({ type: "number", operator: "greater-than", multiple: true }),
        col("total"),
        [1, 2],
      ),
    ).toEqual({ error: "Expected one value, not several." });
    expect(parameterFilter(parameter({ type: "text" }), column, ["paid"])).toEqual(
      call("=", [column, lit("paid")]),
    );
  });

  it("adds nothing without a value", () => {
    for (const value of [null, undefined, "", "  ", [], ["", " "]]) {
      expect(parameterFilter(parameter({ type: "text" }), column, value)).toBeNull();
    }
  });

  it("compares with a date as the builder does", () => {
    const at = col("created_at");
    expect(parameterFilter(parameter({ type: "date" }), at, "2026-03-08")).toEqual(
      call("=", [at, lit("2026-03-08", "date")]),
    );
    expect(
      parameterFilter(parameter({ type: "date", operator: "greater-than" }), at, "2026-03-08"),
    ).toEqual(call(">", [at, lit("2026-03-08", "date")]));
    expect(
      parameterFilter(parameter({ type: "date", operator: "between" }), at, [
        "2026-03-01",
        "2026-03-08",
      ]),
    ).toEqual(call("between", [at, lit("2026-03-01", "date"), lit("2026-03-08", "date")]));
    expect(
      parameterFilter(parameter({ type: "date", multiple: true }), at, [
        "2026-03-01",
        "2026-03-08",
      ]),
    ).toEqual(call("in", [at, lit("2026-03-01", "date"), lit("2026-03-08", "date")]));
    // Before, an instant made an empty range and the question silently returned no rows.
    for (const value of ["2026-01-15T10:00:00Z", "soon", 20260115, "2026-02-30"]) {
      expect(parameterFilter(parameter({ type: "date" }), at, value)).toHaveProperty("error");
    }
    expect(parameterFilter(parameter({ type: "date" }), at, "2026-01-15T10:00:00Z")).toEqual({
      error: "Expected a date, such as 2026-01-15.",
    });
    expect(
      parameterFilter(parameter({ type: "date" }), at, {
        type: "absolute",
        from: "2026-01-01",
        to: null,
      }),
    ).toEqual({ error: "Expected a date, such as 2026-01-15." });
  });

  it("makes ranges of dates", () => {
    const at = col("created_at");
    expect(
      parameterFilter(parameter({ type: "date-range" }), at, {
        type: "absolute",
        from: "2026-01-01",
        to: "2026-01-31",
      }),
    ).toEqual(call("time-range", [at, lit("2026-01-01", "date"), lit("2026-02-01", "date")]));
    expect(
      parameterFilter(parameter({ type: "date-range" }), at, {
        type: "absolute",
        from: "2026-01-01T10:00:00Z",
        to: null,
      }),
    ).toEqual(call("time-range", [at, lit("2026-01-01T10:00:00Z", "datetime"), lit(null)]));
    expect(
      parameterFilter(parameter({ type: "date-range" }), at, {
        type: "relative",
        direction: "last",
        amount: 7,
        unit: "day",
        includeCurrent: true,
      }),
    ).toEqual(
      call("time-relative", [at], {
        direction: "last",
        amount: 7,
        unit: "day",
        includeCurrent: true,
      }),
    );
    expect(parameterFilter(parameter({ type: "date-range" }), at, "2026-01-01")).toEqual({
      error: "Expected a range of dates.",
    });
    expect(
      parameterFilter(parameter({ type: "date-range" }), at, {
        type: "absolute",
        from: null,
        to: null,
      }),
    ).toEqual({ error: "Choose at least one end of the range." });
    expect(
      parameterFilter(parameter({ type: "date-range", operator: "greater-than" }), at, {
        type: "absolute",
        from: "2026-01-01",
        to: null,
      }),
    ).toEqual({ error: "A range of dates can only filter with between." });
  });

  it("makes the filter the builder makes for the same choice", () => {
    const status = { ref: column, baseType: "string" as const };
    expect(
      parameterFilter(parameter({ type: "text", operator: "starts-with" }), column, "pa"),
    ).toEqual(buildFilter(status, "starts-with", { editor: "one", value: "pa" }));
    const at = { ref: col("created_at"), baseType: "datetime" as const };
    expect(
      parameterFilter(parameter({ type: "date-range" }), at.ref, {
        type: "absolute",
        from: "2026-01-01",
        to: "2026-01-31",
      }),
    ).toEqual(
      buildFilter(at, "time-range", { editor: "date-range", from: "2026-01-01", to: "2026-01-31" }),
    );
  });
});

describe("applyParameters", () => {
  it("adds each parameter's filter to its target stage", () => {
    const query = ordersQuery({ aggregations: [{ name: "count", expr: call("count", []) }] }, {});
    const result = applyParameters(
      query,
      [
        {
          parameter: parameter({ id: "status", type: "text", multiple: true }),
          target: { type: "column", stage: 0, column: col("status") },
        },
        {
          parameter: parameter({ id: "min", type: "number", operator: "greater-than" }),
          target: { type: "column", stage: 1, column: col("count") },
        },
        {
          parameter: parameter({ id: "unused", type: "text", default: "x" }),
          target: { type: "column", stage: 0, column: custom("missing") },
        },
        {
          parameter: parameter({ id: "far", type: "text" }),
          target: { type: "column", stage: 9, column: col("status") },
        },
      ],
      { status: ["paid", "pending"], min: 2, far: "x" },
    );
    const next = result.query as StructuredQuery;
    expect(next.stages[0]!.filters).toEqual([
      call("in", [col("status"), lit("paid"), lit("pending")]),
      call("=", [custom("missing"), lit("x")]),
    ]);
    expect(next.stages[1]!.filters).toEqual([call(">", [col("count"), lit(2)])]);
    expect(result.diagnostics.map((d) => d.code)).toEqual(["invalid-parameter"]);
    // The filter on a custom column that does not exist is for resolve to report.
    expect(resolve(next, metadata).diagnostics.map((d) => d.code)).toEqual(["unknown-custom"]);
  });

  it("gives native queries their tag values", () => {
    const native = {
      type: "native" as const,
      version: 1 as const,
      datasourceId: DATASOURCE,
      text: "select {{a}}",
      tags: [{ name: "a", kind: "value" as const, type: "text" as const }],
    };
    const result = applyParameters(
      native,
      [{ parameter: parameter({ id: "p", type: "text" }), target: { type: "tag", name: "a" } }],
      { p: "hello" },
    );
    expect(result.query).toBe(native);
    expect(result.tagValues).toEqual({ a: "hello" });
  });
});

describe("resolveRelativeTimes", () => {
  const NOW = Date.parse("2026-03-10T15:00:00Z");
  const NY = "America/New_York";
  const at = col("created_at");
  const run = (filter: Parameters<typeof call>[1][number], zone = NY, weekStart: 0 | 1 = 1) =>
    resolveRelativeTimes(ordersQuery({ filters: [filter] }), NOW, zone, weekStart).stages[0]!
      .filters![0];
  const range = (from: string | null, to: string | null) =>
    call("time-range", [
      at,
      from === null ? lit(null) : lit(from, "datetime"),
      to === null ? lit(null) : lit(to, "datetime"),
    ]);

  it("turns relative periods into ranges of instants on the report zone's calendar", () => {
    expect(
      run(
        call("time-relative", [at], {
          direction: "last",
          amount: 7,
          unit: "day",
          includeCurrent: false,
        }),
      ),
    ).toEqual(range("2026-03-03T05:00:00.000Z", "2026-03-10T04:00:00.000Z"));
    expect(
      run(
        call("time-relative", [at], {
          direction: "current",
          amount: 1,
          unit: "month",
          includeCurrent: false,
        }),
      ),
    ).toEqual(range("2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"));
    // Weeks start on the configured day.
    expect(
      run(
        call("time-relative", [at], {
          direction: "current",
          amount: 1,
          unit: "week",
          includeCurrent: false,
        }),
        "UTC",
        0,
      ),
    ).toEqual(range("2026-03-08T00:00:00.000Z", "2026-03-15T00:00:00.000Z"));
    expect(
      run(
        call("time-relative", [at], {
          direction: "current",
          amount: 1,
          unit: "week",
          includeCurrent: false,
        }),
        "UTC",
        1,
      ),
    ).toEqual(range("2026-03-09T00:00:00.000Z", "2026-03-16T00:00:00.000Z"));
  });

  it("turns comparisons of truncated times into ranges on the time itself", () => {
    const month = call("time-bucket", [at], { unit: "month" });
    expect(run(call("=", [month, lit("2026-03-01", "date")]))).toEqual(
      range("2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"),
    );
    expect(run(call("!=", [lit("2026-03-01", "date"), month]))).toEqual(
      call("not", [range("2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z")]),
    );
    expect(run(call("<", [month, lit("2026-03-15", "date")]))).toEqual(
      range(null, "2026-04-01T04:00:00.000Z"),
    );
    expect(run(call(">=", [month, lit("2026-03-01", "date")]))).toEqual(
      range("2026-03-01T05:00:00.000Z", null),
    );
    expect(run(call(">", [month, lit("2026-03-01", "date")]))).toEqual(
      range("2026-04-01T04:00:00.000Z", null),
    );
    expect(run(call("in", [month, lit("2026-01-01", "date"), lit("2026-03-01", "date")]))).toEqual(
      call("or", [
        range("2026-01-01T05:00:00.000Z", "2026-02-01T05:00:00.000Z"),
        range("2026-03-01T05:00:00.000Z", "2026-04-01T04:00:00.000Z"),
      ]),
    );
    expect(
      run(call("between", [month, lit("2026-01-01", "date"), lit("2026-02-01", "date")])),
    ).toEqual(range("2026-01-01T05:00:00.000Z", "2026-03-01T05:00:00.000Z"));
  });

  it("does not throw on a time at the edge of the calendar", () => {
    // Before, a day the zone's offset could not be read for threw a RangeError.
    const edge = lit("275760-09-13", "date");
    expect(() => run(call("time-range", [at, edge, lit(null)]))).not.toThrow();
    const month = call("time-bucket", [at], { unit: "month" });
    const bucket = run(call("=", [month, edge]), "UTC");
    expect(() =>
      resolve(ordersQuery({ filters: [bucket as Parameters<typeof call>[1][number]] }), metadata),
    ).not.toThrow();
    expect(
      resolve(
        ordersQuery({ filters: [bucket as Parameters<typeof call>[1][number]] }),
        metadata,
      ).diagnostics.map((d) => d.code),
    ).toEqual(["invalid-literal"]);
  });

  it("turns days, local times, and now into instants", () => {
    expect(
      run(call("time-range", [at, lit("2026-03-08", "date"), lit("2026-03-08T12:00", "datetime")])),
    ).toEqual(range("2026-03-08T05:00:00.000Z", "2026-03-08T16:00:00.000Z"));
    expect(run(call("<", [at, call("now", [])]))).toEqual(
      call("<", [at, lit("2026-03-10T15:00:00.000Z", "datetime")]),
    );
    // Anything else is left alone.
    const other = call("=", [col("status"), lit("paid")]);
    expect(run(other)).toEqual(other);
  });
});
