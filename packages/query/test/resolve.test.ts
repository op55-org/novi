import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  arity,
  BUILTIN_FUNCTIONS,
  binsFor,
  createFunctionRegistry,
  define,
  formatPath,
  param,
  paramAt,
  parsePath,
  resolve,
  resolveTableExpression,
} from "../src/index.ts";
import {
  column,
  MISSING_QUESTION,
  metadata,
  orders,
  ordersQuery,
  people,
  products,
  QUESTION,
  vendors,
} from "./fixtures.ts";

const codes = (query: Parameters<typeof resolve>[0]) =>
  resolve(query, metadata).diagnostics.map((d) => [d.path, d.code]);

describe("paths", () => {
  it("formats and parses paths into query documents", () => {
    expect(formatPath(["stages", 0, "filters", 1, "args", 0])).toBe("stages[0].filters[1].args[0]");
    expect(parsePath("stages[0].filters[1].args[0]")).toEqual([
      "stages",
      0,
      "filters",
      1,
      "args",
      0,
    ]);
    expect(parsePath("source")).toEqual(["source"]);
    expect(parsePath("")).toEqual([]);
    expect(parsePath("stages[x]")).toBeUndefined();
    expect(parsePath("stages..a")).toBeUndefined();
  });
});

describe("resolve", () => {
  it("identifies the saved source of a lost column in the first stage and in a join", () => {
    const source = { type: "question" as const, questionId: QUESTION };
    const query = ordersQuery({
      joins: [{ alias: "j", source, strategy: "inner", on: lit(true) }],
      fields: [col("gone"), col("other", { join: "j" })],
    });
    const { diagnostics } = resolve({ ...query, source }, metadata);
    expect(
      diagnostics.filter((d) => d.code === "unknown-column").map((d) => d.missingColumn),
    ).toEqual([
      { questionId: QUESTION, name: "gone" },
      { questionId: QUESTION, name: "other" },
    ]);
  });
  it("binds columns of the source, joins, foreign keys, and custom columns", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "people",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "people" })]),
        },
      ],
      custom: [
        { name: "double_total", expr: call("*", [col("total"), lit(2)]) },
        { name: "quadruple", expr: call("*", [custom("double_total"), lit(2)]) },
      ],
      filters: [
        call("=", [col("category", { via: ["product_id"] }), lit("Gadgets")]),
        call("=", [col("country", { via: ["product_id", "vendor_id"] }), lit("US")]),
        call(">", [custom("quadruple"), lit(10)]),
        call("=", [col("active", { join: "people" }), lit(true)]),
      ],
    });
    const resolved = resolve(query, metadata);
    expect(resolved.diagnostics).toEqual([]);
    const stage = resolved.stages[0]!;
    expect(stage.via.map((via) => via.path)).toEqual([["product_id"], ["product_id", "vendor_id"]]);
    expect(stage.via[1]!.key.name).toBe("vendor_id");
    expect(stage.custom[1]!.expr.type).toBe("decimal");
    // Default output: visible input columns, visible join columns, then custom columns.
    expect(stage.outputs.map((output) => output.name)).toEqual([
      "id",
      "product_id",
      "user_id",
      "total",
      "quantity",
      "status",
      "created_at",
      "people__id",
      "people__name",
      "people__email",
      "people__signed_up",
      "people__active",
      "double_total",
      "quadruple",
    ]);
  });

  it("deduplicates foreign-key joins by path", () => {
    const query = ordersQuery({
      fields: [
        col("id"),
        col("category", { via: ["product_id"] }),
        col("title", { via: ["product_id"] }),
        col("name", { via: ["user_id"] }),
      ],
    });
    const resolved = resolve(query, metadata);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.stages[0]!.via.map((via) => via.path)).toEqual([["product_id"], ["user_id"]]);
    expect(resolved.stages[0]!.outputs.map((output) => output.name)).toEqual([
      "id",
      "product_id__category",
      "product_id__title",
      "user_id__name",
    ]);
  });

  it("types expressions and calls", () => {
    const query = ordersQuery({
      custom: [
        { name: "a", expr: call("+", [col("quantity"), lit(1)]) },
        { name: "b", expr: call("/", [col("quantity"), lit(2)]) },
        {
          name: "c",
          expr: call("time-bucket", [col("signed_up", { via: ["user_id"] })], { unit: "month" }),
        },
        { name: "d", expr: call("time-bucket", [col("created_at")], { unit: "day" }) },
        {
          name: "e",
          expr: call("case", [call(">", [col("total"), lit(10)]), lit("big"), lit("small")]),
        },
        { name: "f", expr: call("coalesce", [col("quantity"), lit(0.5)]) },
        { name: "g", expr: call("round", [col("total")]) },
        { name: "h", expr: call("round", [col("total"), lit(1)]) },
        { name: "i", expr: call("bin", [col("quantity")], { width: 5 }) },
      ],
    });
    const resolved = resolve(query, metadata);
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.stages[0]!.custom.map((named) => named.expr.type)).toEqual([
      "integer",
      "float",
      "date",
      "datetime",
      "string",
      "float",
      "integer",
      "decimal",
      "integer",
    ]);
  });

  it("works out bins from the field's range", () => {
    expect(binsFor(3, 487, 10)).toEqual({ width: 50, origin: 0 });
    expect(binsFor(0.1, 0.9, 4)).toEqual({ width: 0.2, origin: 0 });
    expect(binsFor(5, 5, 10)).toEqual({ width: 1, origin: 5 });
    const resolved = resolve(
      ordersQuery({
        breakouts: [{ name: "total_bins", expr: call("bin", [col("total")], { count: 10 }) }],
      }),
      metadata,
    );
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.stages[0]!.outputs[0]!.column.binning).toEqual({ width: 50, origin: 0 });
    const unknown = resolve(
      ordersQuery({
        breakouts: [{ name: "q", expr: call("bin", [col("quantity")], { count: 10 }) }],
      }),
      metadata,
    );
    expect(unknown.diagnostics.map((d) => d.code)).toEqual(["invalid-option"]);
  });

  it("reads a later stage's input from the stage before", () => {
    const query = ordersQuery(
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      },
      {
        filters: [call(">", [col("sum_total"), lit(100)])],
        orderBy: [{ by: col("sum_total"), direction: "desc" }],
        limit: 5,
      },
    );
    const resolved = resolve(query, metadata);
    expect(resolved.diagnostics).toEqual([]);
    const second = resolved.stages[1]!;
    expect(second.input).toEqual({ type: "stage", index: 0 });
    expect(second.inputColumns.map((column) => column.name)).toEqual(["status", "sum_total"]);
    expect(second.outputs.map((output) => [output.name, output.column.kind])).toEqual([
      ["status", "breakout"],
      ["sum_total", "aggregation"],
    ]);
  });

  it("sorts a stage that groups by its groupings when it has no sort", () => {
    const resolved = resolve(
      ordersQuery({
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "quantity", expr: col("quantity") },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      }),
      metadata,
    );
    expect(resolved.stages[0]!.orderBy.map((order) => [order.expr.kind, order.implied])).toEqual([
      ["output", true],
      ["output", true],
    ]);
  });

  it("reads a saved question as a source", () => {
    const query = {
      ...ordersQuery({
        filters: [call(">", [col("sum_total"), lit(100)])],
        breakouts: [{ name: "vendor", expr: col("name", { via: ["category"] }) }],
      }),
      source: { type: "question" as const, questionId: QUESTION },
    };
    const resolved = resolve(query, metadata);
    // `category` is not a key, so it cannot be followed.
    expect(resolved.diagnostics.map((d) => [d.path, d.code])).toEqual([
      ["stages[0].breakouts[0].expr", "unknown-foreign-key"],
    ]);
    expect(resolved.source).toMatchObject({ type: "question", name: "Revenue by category" });
  });
});

describe("diagnostics", () => {
  it.each([
    ["string", ["type-mismatch"]],
    ["boolean", ["type-mismatch"]],
    ["decimal", ["type-mismatch"]],
    ["unknown", ["type-mismatch"]],
  ] as const)(
    "follows a key to a column of %s only where the two can be compared",
    (type, codes) => {
      const retyped = {
        ...products,
        columns: products.columns.map((c) => (c.name === "id" ? column("id", type) : c)),
      };
      const resolved = resolve(
        ordersQuery({ fields: [col("id"), col("category", { via: ["product_id"] })] }),
        metadataFrom([orders, retyped, vendors, people]),
      );
      expect(resolved.diagnostics.map((d) => d.code)).toEqual(codes);
      if (codes.length)
        expect(resolved.diagnostics[0]).toMatchObject({
          path: "stages[0].fields[1]",
          message:
            "Product ID points to Products → ID. Their stored values cannot be matched exactly. Ask an administrator to fix the link in the data model.",
        });
    },
  );

  it("reports what is broken, where, without throwing", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "p",
          source: { type: "table", schema: "public", table: "nope" },
          strategy: "left",
          on: call("=", [col("product_id"), col("id", { join: "p" })]),
        },
      ],
      custom: [
        { name: "later", expr: custom("earlier") },
        { name: "earlier", expr: lit(1) },
      ],
      filters: [
        call("=", [col("missing"), lit(1)]),
        call("frobnicate", [col("total")]),
        call("contains", [col("total"), lit("x")]),
        call("sum", [col("total")]),
        col("total"),
        call("=", [col("total")]),
        call("time-bucket", [col("created_at")], { unit: "fortnight" }),
        call("=", [col("x", { join: "nobody" }), lit(1)]),
        call("=", [lit("2026-13-45", "date"), lit(1)]),
        { type: "attribute", name: "region" },
      ],
      aggregations: [
        { name: "bad", expr: col("total") },
        { name: "nested", expr: call("sum", [call("count", [])]) },
        { name: "outside", expr: call("+", [call("sum", [col("total")]), col("quantity")]) },
      ],
      orderBy: [{ by: { type: "output", name: "nothing" }, direction: "asc" }],
    });
    expect(codes(query)).toEqual([
      ["stages[0].joins[0].source", "unknown-table"],
      ["stages[0].custom[0].expr", "unknown-custom"],
      ["stages[0].filters[0].args[0]", "unknown-column"],
      ["stages[0].filters[1]", "unknown-function"],
      ["stages[0].filters[2].args[0]", "type-mismatch"],
      ["stages[0].filters[3]", "aggregate-not-allowed"],
      ["stages[0].filters[3]", "type-mismatch"],
      ["stages[0].filters[4]", "type-mismatch"],
      ["stages[0].filters[5].args", "wrong-arguments"],
      ["stages[0].filters[6].options", "invalid-option"],
      ["stages[0].filters[6]", "type-mismatch"],
      ["stages[0].filters[7].args[0]", "unknown-join"],
      ["stages[0].filters[8].args[0]", "invalid-literal"],
      ["stages[0].filters[9]", "attribute-not-allowed"],
      ["stages[0].aggregations[0].expr", "aggregate-required"],
      ["stages[0].aggregations[0].expr", "aggregate-required"],
      ["stages[0].aggregations[1].expr.args[0]", "aggregate-not-allowed"],
      ["stages[0].aggregations[2].expr.args[1]", "aggregate-required"],
      ["stages[0].orderBy[0].by", "unknown-output"],
    ]);
  });

  it("types arguments as the engines will run them", () => {
    const at = (expr: Parameters<typeof call>[1][number]) =>
      codes(ordersQuery({ custom: [{ name: "v", expr }] }));
    // Values of a `same` parameter unify to one type; a missing value fits any.
    expect(at(call("coalesce", [lit(null), lit(1), lit("x")]))).toEqual([
      ["stages[0].custom[0].expr.args[2]", "type-mismatch"],
    ]);
    expect(at(call("coalesce", [lit(null), col("quantity"), lit(2.5)]))).toEqual([]);
    expect(at(call("coalesce", [col("status"), lit("none")]))).toEqual([]);
    // Arity is the registry's: coalesce takes two values or more.
    expect(at(call("coalesce", [lit(1)]))).toEqual([
      ["stages[0].custom[0].expr.args", "wrong-arguments"],
    ]);
    expect(at(call("in", [col("status"), lit("paid"), lit(3)]))).toEqual([
      ["stages[0].custom[0].expr.args[2]", "type-mismatch"],
    ]);
    // A cast reads text or numbers, not true and false.
    expect(at(call("to-number", [call("=", [col("quantity"), lit(1)])]))).toEqual([
      ["stages[0].custom[0].expr", "wrong-arguments"],
    ]);
    expect(at(call("to-number", [col("status")]))).toEqual([]);
    // The values of `case` unify to one type too.
    expect(at(call("case", [lit(true), lit(1), lit("x")]))).toEqual([
      ["stages[0].custom[0].expr", "wrong-arguments"],
    ]);
  });

  describe("a value of the wrong type", () => {
    const payload = metadataFrom([
      { ...orders, columns: [...orders.columns, column("payload", "json")] },
      products,
      vendors,
      people,
    ]);
    /** What is said of the types in an expression, or in a query. */
    const said = (query: Parameters<typeof resolve>[0], over = payload) =>
      resolve(query, over)
        .diagnostics.filter((d) => /^(type-mismatch|wrong-arguments)$/.test(d.code))
        .map((d) => d.message);
    const saidOf = (expr: Parameters<typeof call>[1][number]) =>
      said(ordersQuery({ custom: [{ name: "v", expr }] }));

    /** What to do about a table's column, which a sync types. */
    const corrected = (name: string) => ` Choose another field, or correct ${name} and sync again.`;

    /** An argument that fits a parameter of each type. */
    const fits = {
      any: col("total"),
      number: col("total"),
      ordered: col("total"),
      same: col("total"),
      string: col("status"),
      boolean: call("=", [col("quantity"), lit(1)]),
      temporal: col("created_at"),
    };
    /** One that does not, with what its refusal says after the function's name. */
    const wrong = {
      number: [col("status"), `needs a number, and Status is text.${corrected("Status")}`],
      string: [col("total"), `needs text, and Total is a number.${corrected("Total")}`],
      boolean: [
        col("status"),
        `needs a condition (true or false), and Status is text.${corrected("Status")}`,
      ],
      temporal: [col("status"), `needs a date or time, and Status is text.${corrected("Status")}`],
      ordered: [
        col("payload"),
        `needs a number, text, or a time, and Payload is JSON.${corrected("Payload")}`,
      ],
      same: [
        col("status"),
        "needs values of one type: Total is a number, and Status is text. Choose another field.",
      ],
    } as const;
    const typed = BUILTIN_FUNCTIONS.flatMap((fn) =>
      fn.params.flatMap(({ name, type }, index) =>
        type === "any" ? [] : [{ fn, name, type, index }],
      ),
    );

    it.each(typed)("is refused by $fn.name's $name by its column", ({ fn, type, index }) => {
      // The arguments of a repeated parameter share one type with the first of them.
      const at = type === "same" ? Math.max(index, 1) : index;
      const args = Array.from({ length: Math.max(arity(fn).min, at + 1) }, (_, place) =>
        place === at ? wrong[type][0] : fits[paramAt(fn, place)?.type ?? "any"],
      );
      const query = ordersQuery({ custom: [{ name: "v", expr: call(fn.name, args) }] });
      expect(
        resolve(query, payload).diagnostics.filter(
          (d) => d.code === "type-mismatch" && d.path === `stages[0].custom[0].expr.args[${at}]`,
        ),
      ).toMatchObject([{ message: `${fn.displayName} ${wrong[type][1]}` }]);
    });

    it("is named as the sentence names it, through a key and as a column of one's own", () => {
      expect(saidOf(call("sum", [col("category", { via: ["product_id"] })]))).toEqual([
        `Sum needs a number, and Product → Category is text.${corrected("Product → Category")}`,
      ]);
      expect(
        said(
          ordersQuery({
            custom: [
              { name: "label", displayName: "Order label", expr: col("status") },
              { name: "twice", expr: call("*", [custom("label"), lit(2)]) },
            ],
          }),
        ),
      ).toEqual(["Multiply needs a number, and Order label is text."]);
    });

    it("is not corrected by a sync where the column is a question's", () => {
      const sum = ordersQuery({
        aggregations: [{ name: "n", expr: call("sum", [col("category")]) }],
      });
      expect(
        said({ ...sum, source: { type: "question", questionId: QUESTION } }, metadata),
      ).toEqual([
        expect.stringMatching(/^Sum needs a number, and .* is text\. Choose another field\.$/),
      ]);
    });

    it("is said of a calculation by its function, and of a constant without writing it out", () => {
      expect(saidOf(call("sum", [call("lower", [col("status")])]))).toEqual([
        "Sum needs a number, and Lowercase gives text.",
      ]);
      expect(saidOf(call("=", [col("total"), lit("EMEA")]))).toEqual([
        "Is needs values of one type: Total is a number, and the value given is text. Use a number there, choose another field, or correct Total and sync again.",
      ]);
      expect(saidOf(call("coalesce", [lit(null), lit(1), lit("x")]))).toEqual([
        "First present needs values of one type: the value given is a number, and another is text.",
      ]);
      // A row policy's words reach the person it limits.
      const policy = call("=", [call("coalesce", [col("status"), lit("EMEA")]), lit(7)]);
      const [problem] = resolveTableExpression(policy, orders).diagnostics;
      expect(problem?.message).toBe(
        "Is needs values of one type: First present gives text, and the value given is a number.",
      );
    });

    it("is said the same way by the functions that check their own arguments", () => {
      expect(saidOf(call("=", [col("payload"), col("payload")]))).toEqual([
        `Is needs a number, text, a time, or a condition, and Payload is JSON.${corrected("Payload")}`,
      ]);
      expect(saidOf(call("to-number", [col("created_at")]))).toEqual([
        `As a number needs text or a number, and Created at is a date or time.${corrected("Created at")}`,
      ]);
      expect(saidOf(call("case", [lit(true), col("total"), col("status")]))).toEqual([
        "Case needs values of one type: Total is a number, and Status is text. Choose another field.",
      ]);
      expect(saidOf(call("case", [col("status"), lit(1)]))).toEqual([
        'Value 1 of a case is where a condition goes, and Status is text: write a comparison there, such as [Status] = "paid".',
      ]);
    });

    it("is what a saved question says once a sync found its columns to hold text", () => {
      const query = ordersQuery({
        filters: [call(">", [col("total"), lit(10)])],
        breakouts: [
          { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
        ],
        aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      });
      const retyped = metadataFrom([
        {
          ...orders,
          columns: orders.columns.map((each) =>
            each.name === "total" || each.name === "created_at"
              ? { ...each, baseType: "string" as const, temporalStorage: null }
              : each,
          ),
        },
        products,
        vendors,
        people,
      ]);
      expect(said(query, metadata)).toEqual([]);
      expect(said(query, retyped)).toEqual([
        "Greater than needs values of one type: Total is text, and the value given is a number. Use text there, choose another field, or correct Total and sync again.",
        `Truncate needs a date or time, and Created at is text.${corrected("Created at")}`,
        `Sum needs a number, and Total is text.${corrected("Total")}`,
      ]);
    });
  });

  it("refuses foreign keys outside the first stage and repeated output names", () => {
    const query = ordersQuery(
      {
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "status", expr: col("quantity") },
        ],
      },
      { filters: [call("=", [col("category", { via: ["product_id"] }), lit("x")])] },
    );
    expect(codes(query)).toEqual([
      ["stages[0].breakouts[1]", "duplicate-name"],
      ["stages[1].filters[0].args[0]", "via-not-allowed"],
    ]);
  });

  it("marks a missing source once, not every column", () => {
    const query = {
      ...ordersQuery({ filters: [call("=", [col("anything"), lit(1)])] }),
      source: { type: "question" as const, questionId: MISSING_QUESTION },
    };
    expect(codes(query)).toEqual([["source", "unknown-question"]]);
  });

  it("refuses a column list in a stage that groups, and invalid names", () => {
    const query = ordersQuery({
      fields: [col("id")],
      aggregations: [{ name: "9lives", expr: call("count", []) }],
    });
    expect(codes(query)).toEqual([
      ["stages[0].fields[0]", "invalid-clause"],
      ["stages[0].aggregations[0].name", "invalid-name"],
    ]);
  });

  it("reports functions the data source cannot run", () => {
    const query = ordersQuery({
      aggregations: [{ name: "median", expr: call("median", [col("total")]) }],
    });
    const resolved = resolve(query, metadata, { supports: new Set(["count", "sum"]) });
    expect(resolved.diagnostics.map((d) => d.code)).toEqual(["unsupported-function"]);
  });
});

describe("function registries", () => {
  it("are instances that take new functions", () => {
    const registry = createFunctionRegistry(BUILTIN_FUNCTIONS);
    registry.register(
      define({
        name: "double",
        category: "math",
        displayName: "Double",
        params: [param("value", "number")],
        returns: "same",
        expand: (c, build) => build.call("*", [c.args[0]!, build.literal(2)]),
        expandsTo: ["*"],
      }),
    );
    expect(() => registry.register(BUILTIN_FUNCTIONS[0]!)).toThrow();
    const query = ordersQuery({ custom: [{ name: "d", expr: call("double", [col("quantity")]) }] });
    expect(resolve(query, metadata).diagnostics.map((d) => d.code)).toEqual(["unknown-function"]);
    const resolved = resolve(query, metadata, { functions: registry });
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.stages[0]!.custom[0]!.expr.type).toBe("integer");
  });
});
