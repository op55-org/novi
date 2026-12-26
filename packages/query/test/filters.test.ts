import type { BaseType, ColumnExpr, Expr } from "@novi/core";
import { call, col, custom, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  buildFilter,
  editFilter,
  type FilterEditor,
  type FilterInput,
  operatorsFor,
  readFilter,
  resolve,
  shiftDay,
} from "../src/index.ts";
import { metadata, ordersQuery } from "./fixtures.ts";

/** A column of each type, as the orders question reads it. */
const COLUMNS: { type: BaseType; ref: ColumnExpr; known: boolean }[] = [
  { type: "string", ref: col("status"), known: true },
  { type: "integer", ref: col("quantity"), known: true },
  { type: "decimal", ref: col("total"), known: true },
  { type: "float", ref: col("price", { via: ["product_id"] }), known: true },
  { type: "boolean", ref: col("active", { via: ["user_id"] }), known: true },
  { type: "date", ref: col("signed_up", { via: ["user_id"] }), known: true },
  { type: "datetime", ref: col("created_at"), known: true },
  { type: "unknown", ref: col("gone"), known: false },
];

/** Inputs a person might give each editor, for a column of `type`. */
function inputs(editor: FilterEditor, type: BaseType, fn: string): FilterInput[] {
  const family = { string: "s", boolean: "b", date: "t", datetime: "t" }[type as string] ?? "n";
  const one = family === "s" ? "paid" : family === "b" ? true : type === "unknown" ? "x" : 5;
  switch (editor) {
    case "none":
      return [{ editor }];
    case "one":
      return fn === "contains" || fn === "starts-with" || fn === "ends-with"
        ? [
            { editor, value: one },
            { editor, value: one, caseSensitive: true },
          ]
        : [{ editor, value: one }];
    case "two":
      return [{ editor, from: 1, to: 10 }];
    case "list":
      if (family === "t") return [{ editor, values: ["2026-01-01", "2026-02-01"] }];
      if (family === "b") return [{ editor, values: [true, false] }];
      if (family === "s") return [{ editor, values: ["paid", "pending", "refunded"] }];
      return [{ editor, values: [1, 2, 3] }];
    case "date":
      return type === "date"
        ? [{ editor, value: "2026-01-15" }]
        : [
            { editor, value: "2026-01-15" },
            { editor, value: "2026-01-15T10:00:00Z" },
          ];
    case "date-range": {
      // Each end is a day or an instant by itself, where the column has times.
      const mixed: FilterInput[] =
        type === "date"
          ? []
          : [
              { editor, from: "2026-01-15", to: "2026-02-01T00:00:00Z" },
              { editor, from: "2026-01-01T09:30:00Z", to: "2026-01-20" },
            ];
      return fn === "time-range"
        ? [
            { editor, from: "2026-01-01", to: "2026-01-31" },
            { editor, from: null, to: "2026-01-31" },
            { editor, from: "2026-01-01", to: null },
            ...mixed,
          ]
        : [{ editor, from: "2026-01-01", to: "2026-01-31" }, ...mixed];
    }
    case "relative":
      return [
        {
          editor,
          period: { direction: "last", amount: 7, unit: "day", includeCurrent: false },
        },
        {
          editor,
          period: { direction: "current", amount: 1, unit: "month", includeCurrent: false },
        },
      ];
  }
}

describe("buildFilter and readFilter", () => {
  it("build every operator for every type, and read it back", () => {
    let count = 0;
    for (const column of COLUMNS) {
      const operators = operatorsFor(column.type);
      expect(operators.length, column.type).toBeGreaterThan(0);
      for (const operator of operators) {
        for (const input of inputs(operator.editor, column.type, operator.fn)) {
          const target = { ref: column.ref, baseType: column.type };
          const filter = buildFilter(target, operator.fn, input);
          const label = `${column.type} ${operator.fn} ${JSON.stringify(input)}`;
          expect(filter, label).not.toHaveProperty("error");
          const query = ordersQuery({ filters: [filter as Expr] });
          if (column.known) expect(resolve(query, metadata).diagnostics, label).toEqual([]);
          const reading = readFilter(query, { stage: 0, clause: "filters", index: 0 }, metadata);
          expect(reading, label).toEqual({
            kind: "operator",
            column: { ref: column.ref, baseType: column.type },
            operator: operator.fn,
            input,
          });
          if (reading?.kind !== "operator") continue;
          expect(buildFilter(reading.column, reading.operator, reading.input), label).toEqual(
            filter,
          );
          count++;
        }
      }
    }
    expect(count).toBeGreaterThan(80);
  });

  it("say which editor each operator needs", () => {
    const editors = (type: BaseType) =>
      Object.fromEntries(operatorsFor(type).map((operator) => [operator.fn, operator.editor]));
    expect(editors("datetime")).toMatchObject({
      "=": "date",
      "<": "date",
      between: "date-range",
      in: "list",
      "is-null": "none",
      "time-relative": "relative",
      "time-range": "date-range",
    });
    expect(editors("decimal")).toMatchObject({ "=": "one", between: "two", in: "list" });
    expect(editors("string")).toMatchObject({ contains: "one", "is-empty": "none" });
  });

  it("compare a time with a day, and make ranges of whole days", () => {
    const at = { ref: col("created_at"), baseType: "datetime" as const };
    expect(buildFilter(at, "=", { editor: "date", value: "2026-01-15" })).toEqual(
      call("=", [col("created_at"), lit("2026-01-15", "date")]),
    );
    expect(
      buildFilter(at, "time-range", { editor: "date-range", from: "2026-01-01", to: "2026-01-31" }),
    ).toEqual(
      call("time-range", [col("created_at"), lit("2026-01-01", "date"), lit("2026-02-01", "date")]),
    );
    expect(
      buildFilter(at, "time-range", {
        editor: "date-range",
        from: "2026-01-01T08:00:00Z",
        to: "2026-01-01T17:00:00Z",
      }),
    ).toEqual(
      call("time-range", [
        col("created_at"),
        lit("2026-01-01T08:00:00Z", "datetime"),
        lit("2026-01-01T17:00:00Z", "datetime"),
      ]),
    );
    expect(
      buildFilter(at, "time-relative", {
        editor: "relative",
        period: { direction: "current", amount: 1, unit: "month", includeCurrent: false },
      }),
    ).toEqual(
      call("time-relative", [col("created_at")], {
        direction: "current",
        amount: 1,
        unit: "month",
        includeCurrent: false,
      }),
    );
    expect(
      buildFilter({ ref: col("status"), baseType: "string" }, "is-empty", { editor: "none" }),
    ).toEqual(call("is-empty", [col("status")]));
  });

  it("refuse values that do not fit, in words", () => {
    const signedUp = { ref: col("signed_up", { via: ["user_id"] }), baseType: "date" as const };
    const total = { ref: col("total"), baseType: "decimal" as const };
    const at = { ref: col("created_at"), baseType: "datetime" as const };
    const cases: [ReturnType<typeof buildFilter>, string][] = [
      [
        buildFilter(signedUp, "=", { editor: "date", value: "2026-01-15T10:00:00Z" }),
        "Expected a date, such as 2026-01-15.",
      ],
      [
        buildFilter(signedUp, "between", {
          editor: "date-range",
          from: "2026-01-15",
          to: "2026-02-01T00:00:00Z",
        }),
        "Expected a date, such as 2026-01-15.",
      ],
      [
        buildFilter(at, "=", { editor: "date", value: "2026-02-30" }),
        '"2026-02-30" is not a date (YYYY-MM-DD).',
      ],
      [buildFilter(total, "=", { editor: "one", value: "abc" }), "Expected a number."],
      [
        buildFilter(total, "contains", { editor: "one", value: "a" }),
        "Contains does not apply to numbers: choose another operator.",
      ],
      [buildFilter(total, "in", { editor: "list", values: [] }), "Choose at least one value."],
      [buildFilter(total, "between", { editor: "one", value: 1 }), "Between needs two values."],
      [
        buildFilter(at, "between", { editor: "date-range", from: "2026-01-01", to: null }),
        "Choose both ends of the range.",
      ],
      [
        buildFilter(at, "time-range", { editor: "date-range", from: null, to: "" }),
        "Choose at least one end of the range.",
      ],
      [
        buildFilter({ ref: { type: "output", name: "count" }, baseType: "integer" }, "=", {
          editor: "one",
          value: 1,
        }),
        "Choose a column to filter.",
      ],
      [buildFilter(total, "frobnicate", { editor: "none" }), "Choose how to compare the column."],
    ];
    for (const [result, error] of cases) expect(result).toEqual({ error });
  });

  it("read anything else as a custom expression", () => {
    const read = (filter: Expr) =>
      readFilter(
        ordersQuery({ filters: [filter] }),
        { stage: 0, clause: "filters", index: 0 },
        metadata,
      );
    for (const filter of [
      call("or", [call("=", [col("status"), lit("a")]), call("=", [col("status"), lit("b")])]),
      call("=", [col("quantity"), col("total")]),
      call("=", [col("total"), lit("5")]),
      call("=", [lit(5), col("total")]),
      call("contains", [col("status"), lit("a")], {}),
      call("=", [col("created_at"), lit("2026-01-15", "datetime")]),
      call("=", [
        call("time-bucket", [col("created_at")], { unit: "month" }),
        lit("2026-01-01", "date"),
      ]),
      call("between", [col("total")]),
    ]) {
      expect(read(filter)).toEqual({ kind: "custom", filter });
    }
    const named = ordersQuery({
      custom: [{ name: "big", expr: call(">", [col("total"), lit(100)]) }],
      filters: [call("=", [custom("big"), lit(true)])],
    });
    expect(readFilter(named, { stage: 0, clause: "filters", index: 0 }, metadata)).toMatchObject({
      kind: "operator",
      column: { ref: custom("big"), baseType: "boolean" },
    });
    expect(readFilter(named, { stage: 0, clause: "filters", index: 3 }, metadata)).toBeUndefined();
  });

  it("move days across months, years, and the years before 100", () => {
    expect(shiftDay("2028-02-28", 1)).toBe("2028-02-29");
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect(shiftDay("9999-12-31", 1)).toBe("10000-01-01");
    expect(shiftDay("0099-03-01", -1)).toBe("0099-02-28");
    expect(shiftDay("275760-09-13", 1)).toBeUndefined();
    expect(shiftDay("soon", 1)).toBeUndefined();
  });
});

describe("editFilter", () => {
  const status = { ref: col("status"), baseType: "string" as const };
  const matchingCase = call("contains", [col("status"), lit("Pro")], { caseSensitive: true });

  it("keeps what the editor does not show, and drops only what the new operator does not take", () => {
    expect(editFilter(matchingCase, status, "contains", { editor: "one", value: "Ship" })).toEqual(
      call("contains", [col("status"), lit("Ship")], { caseSensitive: true }),
    );
    expect(
      editFilter(matchingCase, status, "starts-with", { editor: "one", value: "Ship" }),
    ).toEqual(call("starts-with", [col("status"), lit("Ship")], { caseSensitive: true }));
    // Turned off in the editor, it is off.
    expect(
      editFilter(matchingCase, status, "contains", {
        editor: "one",
        value: "Ship",
        caseSensitive: false,
      }),
    ).toEqual(call("contains", [col("status"), lit("Ship")], { caseSensitive: false }));
    // An operator that does not take it leaves it.
    expect(editFilter(matchingCase, status, "in", { editor: "list", values: ["Shipped"] })).toEqual(
      call("in", [col("status"), lit("Shipped")]),
    );
  });
});
