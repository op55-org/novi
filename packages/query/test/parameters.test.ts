import type {
  Parameter,
  ParameterType,
  ParameterValue,
  ParameterValues,
  StructuredQuery,
  TemplateTag,
} from "@novi/core";
import { call, col, custom, lit, PARAMETER_COMPARISONS, PARAMETER_OPERATORS } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  applyParameters,
  buildFilter,
  controlParameter,
  filterRank,
  filterTargets,
  listsTargets,
  outsideColumns,
  type ParameterSource,
  parameterComparisons,
  parameterFilter,
  parameterTypeOf,
  parameterValuesFor,
  resolve,
  resolveRelativeTimes,
  reviewValuesError,
  tagMismatch,
  valueWords,
  visitorMayAsk,
} from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery } from "./fixtures.ts";

const parameter = (extra: Partial<Parameter> & Pick<Parameter, "type">): Parameter => ({
  id: "p1",
  name: "Filter",
  slug: "filter",
  ...extra,
});

it("requires a supplied value even for a SQL variable named constructor", () => {
  const inputs = [
    {
      id: "question",
      name: "Records",
      parameters: [parameter({ id: "constructor", type: "text", required: true })],
    },
  ];
  expect(reviewValuesError(inputs, { question: {} })?.code).toBe("invalid-request");
  expect(reviewValuesError(inputs, { question: { constructor: "Ada" } })).toBeNull();
});

it("identifies both occurrences of an absolute range boundary in a repeated hour", () => {
  const words = (from: string) =>
    valueWords(
      parameter({ type: "date-range" }),
      { type: "absolute", from, to: null },
      "America/New_York",
    );
  expect(words("2026-11-01T05:30:00Z")).toContain("(UTC−4)");
  expect(words("2026-11-01T06:30:00Z")).toContain("(UTC−5)");
  expect(words("2026-11-01T07:30:00Z")).not.toContain("UTC");
});

it("only reads target choices for comparisons with a list", () => {
  const reads = (spec: Pick<Parameter, "type" | "operator">) =>
    listsTargets(parameter({ ...spec, values: { source: "targets" } }));
  expect(reads({ type: "number" })).toBe(true);
  expect(reads({ type: "number", operator: "not-equals" })).toBe(true);
  expect(reads({ type: "text", operator: "not-equals" })).toBe(true);
  expect(reads({ type: "number", operator: "greater-than" })).toBe(false);
  expect(reads({ type: "number", operator: "between" })).toBe(false);
  expect(reads({ type: "text", operator: "starts-with" })).toBe(false);
  expect(reads({ type: "text", operator: "contains" })).toBe(false);
  expect(reads({ type: "date" })).toBe(false);
  expect(reads({ type: "boolean" })).toBe(false);
});

it("keeps for a comparison the settings its control has, and a fixed list for all of them", () => {
  const kept = (spec: Pick<Parameter, "type" | "operator" | "values">) => {
    const { values, multiple } = controlParameter(parameter({ ...spec, multiple: true }));
    return [values?.source, multiple];
  };
  const targets = { source: "targets" as const };
  const list = { source: "list" as const, options: [{ value: 3 }] };
  expect(kept({ type: "number", operator: "not-equals", values: targets })).toEqual([
    "targets",
    true,
  ]);
  expect(kept({ type: "text", operator: "contains", values: targets })).toEqual([undefined, true]);
  expect(kept({ type: "number", operator: "greater-than", values: targets })).toEqual([
    undefined,
    undefined,
  ]);
  expect(kept({ type: "number", operator: "greater-than", values: list })).toEqual([
    "list",
    undefined,
  ]);
  expect(kept({ type: "boolean", values: list })).toEqual(["list", undefined]);
});

it.each([
  // Whatever the comparison, a fixed list is the limit of what a visitor may ask.
  [{ type: "number", operator: "greater-than" }, [10, 50, 100], 50, true],
  [{ type: "number", operator: "greater-than" }, [10, 50, 100], "50.0", true],
  [{ type: "number", operator: "greater-than" }, [10, 50, 100], 11, false],
  [{ type: "number", operator: "between" }, [10, 50, 100], [10, 100], true],
  [{ type: "number", operator: "between" }, [10, 50, 100], [10, 99], false],
  [{ type: "text", operator: "contains" }, ["EM"], "E", false],
  [{ type: "text", operator: "not-equals", multiple: true }, ["EMEA"], ["EMEA", "APAC"], false],
  [{ type: "date", operator: "greater-than" }, ["2026-01-15"], "2026-01-15", true],
  [{ type: "date", operator: "greater-than" }, ["2026-01-15"], "2026-01-14", false],
  [{ type: "boolean" }, ["true"], true, true],
  [{ type: "boolean" }, ["true"], false, false],
  // Text is compared exactly as it is stored, and a number by its digits.
  [{ type: "text" }, ["York"], "York ", false],
  [{ type: "text" }, ["York"], "york", false],
  [{ type: "text", multiple: true }, ["York"], ["York", ""], false],
  [{ type: "number" }, ["9007199254740993"], "9.007199254740993e15", true],
  [{ type: "number" }, ["9007199254740993"], "9007199254740992", false],
  [{ type: "date-range" }, ["2026-01-01~2026-01-31"], "2026-01-01~2026-02-28", false],
  // The default the publisher approved is taken whole, on the list or not.
  [{ type: "text", default: "Leeds" }, ["York"], "Leeds", true],
  [{ type: "text", default: "Leeds" }, ["York"], "London", false],
  [{ type: "number", default: 7 }, [1], "7.0", true],
  [{ type: "text", multiple: true, default: ["Leeds", "Hull"] }, ["York"], ["Leeds", "Hull"], true],
  [{ type: "text", multiple: true, default: ["Leeds", "Hull"] }, ["York"], ["Leeds"], false],
  [{ type: "text", multiple: true, default: ["Leeds"] }, ["York"], ["Leeds", "York"], false],
  // No value, and a filter without a list, are not limited; a value of another kind is refused.
  [{ type: "number", operator: "greater-than" }, [10], null, true],
  [{ type: "number", operator: "greater-than" }, null, 11, true],
  [{ type: "number", operator: "greater-than" }, null, "eleven", false],
] as const)("a visitor may ask %j of the list %j for %j: %s", (spec, options, value, may) => {
  const values = options && {
    source: "list" as const,
    options: options.map((value) => ({ value })),
  };
  const asked = spec as Partial<Parameter> & Pick<Parameter, "type">;
  const filter = parameter({ ...asked, ...(values ? { values } : {}) });
  expect(visitorMayAsk(filter, value as ParameterValue)).toBe(may);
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

it("gives each column the kind of filter made on it, categories and dates before others, keys last", () => {
  const offered = (stage: number) =>
    filterTargets(ordersQuery({}), metadata)
      .filter((target) => target.stage === stage && !target.field?.via)
      .map((target) => [target.displayName, parameterTypeOf(target.baseType), filterRank(target)]);
  expect(offered(0)).toEqual([
    ["ID", "number", 2],
    ["Product ID", "number", 2],
    ["User ID", "number", 2],
    ["Total", "number", 1],
    ["Quantity", "number", 1],
    ["Status", "text", 0],
    ["Created at", "date-range", 0],
    ["Note", "text", 1],
  ]);
  expect(parameterTypeOf("boolean")).toBe("boolean");
  expect(parameterTypeOf("json")).toBeUndefined();
  // Its own name, without the key that leads to it.
  expect(
    filterTargets(ordersQuery({}), metadata, "text").find((target) => target.field?.via)
      ?.displayName,
  ).toBe("Title");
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
    // An instant would make an empty range, and the question would silently return no rows.
    for (const value of ["soon", 20260115, "2026-02-30"]) {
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
    // A list of one is that one, as its words read it, and a blank in it is none.
    const january = "2026-01-01~2026-01-31";
    const period = parameter({ type: "date-range" });
    for (const list of [[january], ["", january]]) {
      expect(parameterFilter(period, at, list)).toEqual(parameterFilter(period, at, january));
      expect(parameterValuesFor(period).words(list, "UTC")).toBe("Jan 1, 2026 – Jan 31, 2026");
    }
    expect(parameterFilter(period, at, [""])).toBeNull();
    expect(parameterFilter(period, at, [january, january])).toEqual({
      error: "Expected a range of dates.",
    });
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

describe("exact numbers", () => {
  it("compares listed and typed decimals digit for digit through the address and predicate", () => {
    const amount = parameter({
      type: "number",
      multiple: true,
      values: {
        source: "list",
        options: [
          { value: "9.007199254740993e15" },
          { value: "-0.123456789012345678910" },
          { value: "-0.00" },
        ],
      },
    });
    const input = parameterValuesFor(amount);
    const typed = ["9007199254740993", "-0.12345678901234567891", 0];
    const chosen = input.selected(["9.007199254740993e15", "-0.123456789012345678910", "-0.00"]);
    expect(input.same(typed, chosen)).toBe(true);
    expect(input.outside(typed)).toBe(false);
    expect(input.outside(["9007199254740992"])).toBe(true);
    expect(input.outside(["-0.12345678901234567892"])).toBe(true);
    expect(input.selected(["1e400"])).toBeUndefined();
    const address = JSON.stringify(input.write(chosen ?? null));
    const sent = input.read(JSON.parse(address));
    expect(parameterFilter(amount, col("amount"), sent)).toEqual(
      call("in", [
        col("amount"),
        lit("9007199254740993", "number"),
        lit("-0.12345678901234567891", "number"),
        lit(0),
      ]),
    );
  });

  it("keeps a number a double would change as exact digits, and refuses what is not a number", () => {
    const number = parameter({ type: "number" });
    expect(parameterFilter(number, col("id"), "9007199254740993")).toEqual(
      call("=", [col("id"), lit("9007199254740993", "number")]),
    );
    expect(parameterFilter(number, col("id"), " 12 ")).toEqual(call("=", [col("id"), lit(12)]));
    expect(parameterFilter(number, col("id"), "-0.12345678901234567891")).toEqual(
      call("=", [col("id"), lit("-0.12345678901234567891", "number")]),
    );
    expect(
      parameterFilter({ ...number, multiple: true }, col("id"), ["1", "9007199254740993"]),
    ).toEqual(call("in", [col("id"), lit(1), lit("9007199254740993", "number")]));
    for (const text of ["12abc", "0x10", "1e400", "Infinity", "1,5"]) {
      expect(parameterFilter(number, col("id"), text)).toEqual({ error: "Expected a number." });
    }
  });
});

describe("what each comparison can be given", () => {
  const SAMPLES: Record<ParameterType, unknown[]> = {
    text: ["a", "b", "c"],
    number: [1, "2.5", 3],
    boolean: [true, false, true],
    date: ["2026-01-15", "2026-02-15", "2026-03-15"],
    "date-range": ["last-7-day", "last-30-day", "current-1-month"],
  };
  const TAKES = { one: [1], several: [1, 2, 3], ends: [1, 2] };
  const cases = Object.keys(SAMPLES).flatMap((type) =>
    PARAMETER_OPERATORS.map((operator) => [type as ParameterType, operator] as const),
  );
  it.each(cases)("%s %s is what its condition takes, published or not", (type, operator) => {
    const comparison = PARAMETER_COMPARISONS[type][operator];
    const targets = { source: "targets" as const };
    for (const multiple of [false, true]) {
      const filter = parameter({ type, operator, multiple, values: targets });
      const published = controlParameter(filter);
      const taken = [1, 2, 3].filter((count) => {
        const value = (count === 1 ? SAMPLES[type][0] : SAMPLES[type].slice(0, count)) as never;
        const made = parameterFilter(filter, col("c"), value);
        // What is left out of a control changes no condition.
        expect(parameterFilter(published, col("c"), value)).toEqual(made);
        return made !== null && !("error" in made);
      });
      const most = comparison?.takes === "several" && !multiple ? "one" : comparison?.takes;
      expect(taken).toEqual(most ? TAKES[most] : []);
      expect(published.multiple ?? false).toBe(multiple && comparison?.takes === "several");
      expect(published.values).toEqual(comparison?.lists ? targets : undefined);
    }
  });
});

describe("comparisons a kind of filter does not make", () => {
  it.each([
    ["text", "between", ["a", "b"]],
    ["text", "less-than", "a"],
    ["number", "contains", 1],
    ["boolean", "greater-than", "true"],
    ["date", "starts-with", "2026-01-15"],
  ] as const)("a %s filter with %s refuses its value, in words", (type, operator, value) => {
    expect(
      parameterFilter(parameter({ type, operator }), col("c"), value as ParameterValue),
    ).toEqual({ error: expect.stringContaining("Choose another condition") });
  });
  it("offers what a filter makes, and nothing to choose for a period", () => {
    expect(parameterComparisons("number")).toEqual([
      "equals",
      "not-equals",
      "between",
      "greater-than",
      "less-than",
    ]);
    expect(parameterComparisons("date-range")).toEqual(["between"]);
  });
  it("does not offer a stored choice the filter cannot apply", () => {
    const options = [{ value: "abc" }, { value: " ", label: "Any" }, { value: "1.0" }];
    const listed = parameter({ type: "number", values: { source: "list", options } });
    expect(parameterValuesFor(listed).options).toEqual([{ value: "1.0" }]);
    expect(parameterValuesFor(parameter({ type: "number" })).options).toBeUndefined();
  });
});

describe("where a filter's choices come from", () => {
  it.each<[Parameter["type"], Parameter["operator"], ParameterSource[]]>([
    ["text", undefined, ["targets", "list", "typed"]],
    // Part of a text is typed, never one of the columns' values.
    ["text", "contains", ["list", "typed"]],
    ["number", "equals", ["targets", "list", "typed"]],
    // One or two numbers are typed: a list of the column's would not be shown.
    ["number", "between", ["list", "typed"]],
    ["number", "greater-than", ["list", "typed"]],
    ["boolean", undefined, ["list", "typed"]],
    ["date", undefined, ["list", "typed"]],
    ["date-range", undefined, ["list", "typed"]],
  ])("a %s filter with %s may take them from %j", (type, operator, sources) => {
    const input = parameterValuesFor(parameter({ type, operator }));
    expect(input.sources).toEqual(sources);
    expect(input.from).toBe("typed");
  });
  it("is what a person types where the columns' values would not be listed", () => {
    const values = { source: "targets" as const };
    expect(parameterValuesFor(parameter({ type: "number", values })).from).toBe("targets");
    const between = parameter({ type: "number", operator: "between", values });
    expect(parameterValuesFor(between).from).toBe("typed");
    const several = parameter({ type: "date", multiple: true, values });
    expect(parameterValuesFor(several).sources).not.toContain("targets");
  });
  it("keeps a choice as it was typed: a number only where nothing of it is lost", () => {
    const number = parameterValuesFor(parameter({ type: "number" }));
    expect(number.asTyped("12")).toBe(12);
    expect(number.asTyped("-0.5")).toBe(-0.5);
    for (const text of ["9007199254740993", "1.50", "1.", "-0", "1e3", " 7", "abc"]) {
      expect(number.asTyped(text)).toBe(text);
    }
    expect(parameterValuesFor(parameter({ type: "text" })).asTyped(" 12 ")).toBe(" 12 ");
  });
  it("knows a value its columns do not hold, for a filter that compares whole values", () => {
    const held = [{ value: "Paid" }, { value: "Open" }];
    const status = parameter({ type: "text", multiple: true, values: { source: "targets" } });
    expect(outsideColumns(status, ["Paid", "Open"], held)).toBe(false);
    expect(outsideColumns(status, ["Paid", "Lost"], held)).toBe(true);
    expect(outsideColumns(status, undefined, held)).toBe(false);
    expect(outsideColumns({ ...status, operator: "contains" }, ["ai"], held)).toBe(false);
    expect(outsideColumns({ ...status, values: undefined }, ["Lost"], held)).toBe(false);
    const amount = parameter({ type: "number", values: { source: "targets" } });
    expect(outsideColumns(amount, "1.00", [{ value: 1 }])).toBe(false);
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
      language: "sql",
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

  const native = {
    type: "native" as const,
    version: 1 as const,
    language: "sql",
    datasourceId: DATASOURCE,
    text: "select * from orders where {{status}}",
    tags: [{ name: "status", kind: "value" as const, type: "text" as const, default: "paid" }],
  };

  it("refuses a value for a wire that would reverse the comparison, and compares nothing without one", () => {
    const query = {
      ...native,
      tags: [
        {
          name: "status",
          kind: "field-filter" as const,
          type: "text" as const,
          operator: "not-equals" as const,
          field: { schema: "public", table: "orders", column: "status" },
        },
      ],
    };
    const target = { type: "tag" as const, name: "status" };
    const apply = (values: ParameterValues, extra: Partial<Parameter> = {}) =>
      applyParameters(
        query,
        [{ parameter: parameter({ type: "text", ...extra }), target }],
        values,
      );
    // Untouched the SQL has its own default, if any; cleared, nothing.
    expect(apply({})).toMatchObject({ diagnostics: [], tagValues: {} });
    expect(apply({ p1: null })).toMatchObject({ diagnostics: [], tagValues: { status: null } });
    expect(apply({ p1: null }, { default: "Paid" }).diagnostics).toEqual([]);
    for (const refused of [apply({ p1: "Paid" }), apply({}, { default: "Paid" })]) {
      expect(refused.diagnostics.map((d) => [d.code, d.message])).toEqual([
        ["invalid-parameter", expect.stringMatching(/“Filter” does not fit this card/)],
      ]);
      expect(refused.tagValues).toEqual({});
    }
    const matching = parameter({ type: "text", operator: "not-equals" });
    expect(
      applyParameters(query, [{ parameter: matching, target }], { p1: "Paid" }).tagValues,
    ).toEqual({ status: "Paid" });
  });

  describe("a filter's values and what a SQL variable takes", () => {
    const tag = (extra: Partial<TemplateTag>): TemplateTag => ({
      name: "status",
      kind: "field-filter",
      type: "text",
      field: { schema: "public", table: "orders", column: "status" },
      ...extra,
    });
    it.each<[string, Partial<Parameter>, Partial<TemplateTag>, ReturnType<typeof tagMismatch>]>([
      ["one of each", { type: "text" }, {}, null],
      ["another type", { type: "number" }, {}, "type"],
      ["another comparison", { type: "text", operator: "not-equals" }, {}, "comparison"],
      [
        "another comparison of numbers",
        { type: "number", operator: "not-equals" },
        { type: "number" },
        "comparison",
      ],
      [
        "another comparison of days",
        { type: "date", operator: "not-equals" },
        { type: "date" },
        "comparison",
      ],
      [
        "several patterns for one",
        { type: "text", operator: "contains", multiple: true },
        { operator: "contains" },
        "count",
      ],
      [
        "one for several",
        { type: "text", operator: "contains" },
        { operator: "contains", multiple: true },
        null,
      ],
      [
        "several under a comparison of one, which says nothing",
        { type: "number", operator: "greater-than", multiple: true },
        { type: "number", operator: "greater-than" },
        null,
      ],
      [
        "both ends",
        { type: "number", operator: "between" },
        { type: "number", operator: "between" },
        null,
      ],
      [
        "both ends for one value",
        { type: "number", operator: "between" },
        { type: "number", kind: "value" },
        "count",
      ],
      [
        "any comparison for a value",
        { type: "text", operator: "contains" },
        { kind: "value" },
        null,
      ],
      ["several values for one", { type: "text", multiple: true }, { kind: "value" }, "count"],
      [
        "several values for several",
        { type: "text", multiple: true },
        { kind: "value", multiple: true },
        null,
      ],
      [
        "a period under either name",
        { type: "date-range", operator: "equals" },
        { type: "date-range", operator: "between" },
        null,
      ],
      [
        "a period for a variable that compares it as none can",
        { type: "date-range" },
        { type: "date-range", operator: "less-than" },
        "variable",
      ],
      [
        "a period compared as none can",
        { type: "date-range", operator: "less-than" },
        { type: "date-range" },
        "comparison",
      ],
      [
        "a comparison of text both ask of numbers",
        { type: "number", operator: "contains" },
        { type: "number", operator: "contains" },
        "variable",
      ],
      [
        "a period for a plain value",
        { type: "date-range" },
        { type: "date-range", kind: "value" },
        "variable",
      ],
    ])("%s", (_name, filter, variable, mismatch) => {
      expect(tagMismatch(parameter({ type: "text", ...filter }), tag(variable))).toBe(mismatch);
    });

    it.each<[string, Partial<Parameter>, Partial<TemplateTag>, RegExp]>([
      ["a field filter", {}, {}, /did not run\. Clear the filter to see the card, or ask the/],
      ["a filter that must have a value", { required: true }, {}, /did not run\. Ask the/],
      ["a field filter that must have one", {}, { required: true }, /did not run\. Ask the/],
      ["a plain value", { type: "date" }, { kind: "value" }, /did not run\. Ask the/],
    ])("says to clear a filter that does not fit only where that helps: %s", (...row) => {
      const [, filter, variable, said] = row;
      const parameterOfIt = parameter({ type: "text", operator: "contains", ...filter });
      const query = { ...native, tags: [tag(variable)] };
      const wire = { parameter: parameterOfIt, target: { type: "tag" as const, name: "status" } };
      const { diagnostics } = applyParameters(query, [wire], { p1: "2026-01-01" });
      expect(diagnostics.map((d) => d.message)).toEqual([expect.stringMatching(said)]);
    });

    it("gives a variable that takes one a single value of a filter that takes several", () => {
      const filter = parameter({ type: "text", operator: "contains", multiple: true });
      const query = { ...native, tags: [tag({ operator: "contains" })] };
      const target = { type: "tag" as const, name: "status" };
      const apply = (value: string[]) =>
        applyParameters(query, [{ parameter: filter, target }], { p1: value });
      expect(apply(["pai"])).toMatchObject({ diagnostics: [], tagValues: { status: ["pai"] } });
      expect(apply(["pai", "pend"]).diagnostics.map((d) => d.message)).toEqual([
        expect.stringMatching(/takes one value of the filter “Filter”/),
      ]);
    });
  });

  it("refuses wiring to a target the query does not have", () => {
    const status = parameter({ id: "status", name: "Status", type: "text" });
    const cases = [
      { query: native, target: { type: "tag" as const, name: "typo" } },
      { query: native, target: { type: "column" as const, stage: 0, column: col("status") } },
      { query: ordersQuery({}), target: { type: "tag" as const, name: "status" } },
      { query: ordersQuery({}), target: { type: "column" as const, stage: 3, column: col("x") } },
    ];
    for (const { query, target } of cases) {
      const result = applyParameters(query, [{ parameter: status, target }], { status: "paid" });
      expect(result.diagnostics.map((d) => [d.code, d.path])).toEqual([
        ["invalid-parameter", "parameters.status"],
      ]);
      // Without a value, a wiring to nothing is still refused.
      expect(applyParameters(query, [{ parameter: status, target }], {}).diagnostics).toHaveLength(
        1,
      );
    }
  });

  it("reads an absent value as the default and a cleared one as no filter", () => {
    const status = parameter({ id: "status", type: "text", default: "paid" });
    const target = { type: "column" as const, stage: 0, column: col("status") };
    const filters = (values: Record<string, string | null>) =>
      (
        applyParameters(ordersQuery({}), [{ parameter: status, target }], values)
          .query as StructuredQuery
      ).stages[0]!.filters ?? [];
    expect(filters({})).toEqual([call("=", [col("status"), lit("paid")])]);
    expect(filters({ status: null })).toEqual([]);
    expect(filters({ status: "" })).toEqual([]);
    expect(filters({ status: "pending" })).toEqual([call("=", [col("status"), lit("pending")])]);

    const tag = { type: "tag" as const, name: "status" };
    const tags = (spec: Parameter, values: Record<string, string | null>) =>
      applyParameters(native, [{ parameter: spec, target: tag }], values).tagValues;
    expect(tags(status, {})).toEqual({ status: "paid" });
    expect(tags(status, { status: null })).toEqual({ status: null });
    // Without a default of its own, the parameter leaves the tag to its own default.
    const plain = parameter({ id: "status", type: "text" });
    expect(tags(plain, {})).toEqual({});
    expect(tags(plain, { status: null })).toEqual({ status: null });
  });

  it("refuses a required parameter without a value, naming it", () => {
    const status = parameter({ id: "status", name: "Status", type: "text", required: true });
    const wiring = [
      { parameter: status, target: { type: "column" as const, stage: 0, column: col("status") } },
      { parameter: status, target: { type: "column" as const, stage: 0, column: col("status") } },
    ];
    const cases: ParameterValues[] = [{}, { status: null }, { status: "" }, { status: [] }];
    for (const values of cases) {
      const result = applyParameters(ordersQuery({}), wiring, values);
      expect(result.diagnostics).toEqual([
        {
          path: "parameters.status",
          code: "parameter-required",
          message: "Status needs a value.",
          severity: "error",
        },
      ]);
    }
    expect(applyParameters(ordersQuery({}), wiring, { status: "paid" }).diagnostics).toEqual([]);
    const withDefault = { ...status, default: "paid" };
    expect(
      applyParameters(ordersQuery({}), [{ ...wiring[0]!, parameter: withDefault }], {}).diagnostics,
    ).toEqual([]);
    expect(
      applyParameters(ordersQuery({}), [{ ...wiring[0]!, parameter: withDefault }], {
        status: null,
      }).diagnostics.map((d) => d.code),
    ).toEqual(["parameter-required"]);
  });
});

describe("resolveRelativeTimes", () => {
  const NOW = Date.parse("2026-03-10T15:00:00Z");
  const NY = "America/New_York";
  const at = col("created_at");
  const run = (
    filter: Parameters<typeof call>[1][number],
    zone = NY,
    weekStart: 0 | 1 = 1,
    now = NOW,
  ) =>
    resolveRelativeTimes(ordersQuery({ filters: [filter] }), now, zone, weekStart).stages[0]!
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

  it("leaves comparisons of truncated times and of days to the compiler", () => {
    const month = call("time-bucket", [at], { unit: "month" });
    for (const filter of [
      call("=", [month, lit("2026-03-01", "date")]),
      call("in", [month, lit("2026-01-01", "date")]),
      call("=", [at, lit("2026-03-01", "date")]),
    ]) {
      expect(run(filter)).toEqual(filter);
    }
  });

  it("never makes an invalid constant valid", () => {
    // February 30th is no day: the range stays as it was, for resolve to report.
    const filter = call("time-range", [at, lit("2026-02-30", "date"), lit(null)]);
    expect(run(filter)).toEqual(filter);
    expect(
      resolve(ordersQuery({ filters: [run(filter) as never] }), metadata).diagnostics.map(
        (d) => d.code,
      ),
    ).toEqual(["invalid-literal"]);
  });

  it("does not throw on a time at the edge of the calendar", () => {
    const edge = lit("275760-09-13", "date");
    expect(() => run(call("time-range", [at, edge, lit(null)]))).not.toThrow();
    const relative = run(
      call("time-relative", [at], {
        direction: "next",
        amount: 10_000,
        unit: "year",
        includeCurrent: false,
      }),
      "UTC",
      1,
      Date.UTC(275000, 0, 1),
    );
    // Past the calendar a Date holds, the end is text resolve reports as no time.
    expect(
      resolve(ordersQuery({ filters: [relative as never] }), metadata).diagnostics.map(
        (d) => d.code,
      ),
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
