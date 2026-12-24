import { call, col, custom, lit, metadataFrom } from "@novi/core";
import { expect, describe as group, it } from "vitest";
import {
  describe,
  describeRows,
  filterText,
  functionsFor,
  operatorsFor,
  requiredMetadata,
  resolve,
  scope,
  sentence,
  slugify,
  suggestName,
  uniqueName,
  wholeTable,
  withQuestions,
} from "../src/index.ts";
import {
  column,
  DATASOURCE,
  metadata,
  orders,
  ordersQuery,
  people,
  products,
  QUESTION,
  vendors,
} from "./fixtures.ts";

group("describe", () => {
  it("describes groupings, aggregations, units, fields, and roles", () => {
    const columns = describe(
      ordersQuery({
        breakouts: [
          {
            name: "created_at_month",
            expr: call("time-bucket", [col("created_at")], { unit: "month" }),
          },
          { name: "category", expr: col("category", { via: ["product_id"] }) },
          { name: "total_bins", expr: call("bin", [col("total")], { width: 50 }) },
        ],
        aggregations: [
          { name: "sum_total", expr: call("sum", [col("total")]) },
          { name: "count", expr: call("count", []) },
          {
            name: "avg_quantity",
            expr: call("avg", [col("quantity")]),
            displayName: "Average size",
          },
        ],
      }),
      metadata,
    );
    expect(columns).toEqual([
      {
        name: "created_at_month",
        displayName: "Created at: Month",
        baseType: "datetime",
        kind: "breakout",
        role: "dimension",
        semanticType: "created-at",
        unit: "month",
        field: { schema: "public", table: "orders", column: "created_at" },
      },
      {
        name: "category",
        displayName: "Product → Category",
        baseType: "string",
        kind: "breakout",
        role: "dimension",
        semanticType: "category",
        field: { schema: "public", table: "products", column: "category", via: ["product_id"] },
      },
      {
        name: "total_bins",
        displayName: "Total: bins of 50",
        baseType: "decimal",
        kind: "breakout",
        role: "dimension",
        semanticType: "currency",
        binning: { width: 50, origin: 0 },
        field: { schema: "public", table: "orders", column: "total" },
        display: { format: { style: "currency", currency: "USD" } },
      },
      {
        name: "sum_total",
        displayName: "Sum of Total",
        baseType: "decimal",
        kind: "aggregation",
        role: "measure",
        semanticType: "currency",
        display: { format: { style: "currency", currency: "USD" } },
        additive: true,
      },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        role: "measure",
        additive: true,
      },
      {
        name: "avg_quantity",
        displayName: "Average size",
        baseType: "float",
        kind: "aggregation",
        role: "measure",
        semanticType: "quantity",
      },
    ]);
  });

  it("marks the measures that add up across groups", () => {
    const sumTotal = call("sum", [col("total")]);
    const columns = describe(
      ordersQuery({
        aggregations: [
          { name: "net", expr: call("-", [sumTotal, call("sum", [col("quantity")])]) },
          { name: "paid", expr: call("count-if", [call("=", [col("status"), lit("Paid")])]) },
          { name: "buyers", expr: call("count-distinct", [col("product_id")]) },
          { name: "ratio", expr: call("/", [sumTotal, call("count", [])]) },
          { name: "largest", expr: call("max", [col("total")]) },
        ],
      }),
      metadata,
    );
    expect(columns.map((column) => [column.name, column.additive === true])).toEqual([
      ["net", true],
      ["paid", true],
      ["buyers", false],
      ["ratio", false],
      ["largest", false],
    ]);
  });

  it("gives raw columns roles from their types and keys", () => {
    const columns = describe(ordersQuery(), metadata);
    expect(columns.map((column) => [column.name, column.kind, column.role])).toEqual([
      ["id", "raw", "dimension"],
      ["product_id", "raw", "dimension"],
      ["user_id", "raw", "dimension"],
      ["total", "raw", "measure"],
      ["quantity", "raw", "measure"],
      ["status", "raw", "dimension"],
      ["created_at", "raw", "dimension"],
    ]);
  });

  it("keeps what a column is as it passes through later stages", () => {
    const columns = describe(
      ordersQuery(
        {
          breakouts: [
            {
              name: "created_at_week",
              expr: call("time-bucket", [col("created_at")], { unit: "week" }),
            },
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
        {
          custom: [
            { name: "doubled", expr: call("*", [col("count"), lit(2)]), displayName: "Doubled" },
          ],
        },
      ),
      metadata,
    );
    expect(columns).toMatchObject([
      { name: "created_at_week", kind: "breakout", role: "dimension", unit: "week" },
      { name: "count", kind: "aggregation", role: "measure" },
      {
        name: "doubled",
        displayName: "Doubled",
        kind: "raw",
        role: "measure",
        baseType: "integer",
      },
    ]);
  });
});

group("scope", () => {
  it("groups columns by where they come from, one foreign key away included", () => {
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
        { name: "a", expr: lit(1) },
        { name: "b", expr: lit(2) },
      ],
    });
    const groups = scope(query, 0, "filters", metadata);
    expect(groups.map((g) => [g.kind, g.displayName, g.columns.length])).toEqual([
      ["input", "Orders", 8],
      ["join", "People", 5],
      ["via", "Product", 5],
      ["via", "User", 5],
      ["custom", "Custom columns", 2],
    ]);
    // Hidden columns are not offered; `details` ones are.
    expect(groups[0]!.columns.map((c) => c.name)).toContain("note");
    expect(groups[0]!.columns.map((c) => c.name)).not.toContain("secret");
    expect(groups[2]!.columns[2]).toMatchObject({
      ref: { type: "column", name: "category", via: ["product_id"] },
      label: "Product → Category",
    });
    // A custom column sees only those before it; a join's condition, the joins up to it.
    expect(
      scope(query, 0, { clause: "custom", index: 1 }, metadata)
        .at(-1)!
        .columns.map((c) => c.name),
    ).toEqual(["a"]);
    expect(scope(query, 0, { clause: "joins", index: 0 }, metadata).map((g) => g.kind)).toEqual([
      "input",
      "join",
      "via",
      "via",
    ]);
  });

  it("offers a key's table only where the resolver would follow the key", () => {
    const offered = (id: ReturnType<typeof column> | undefined) =>
      scope(
        ordersQuery(),
        0,
        "filters",
        metadataFrom([
          orders,
          {
            ...products,
            columns: products.columns.flatMap((c) => (c.name === "id" ? (id ? [id] : []) : [c])),
          },
          vendors,
          people,
        ]),
      )
        .filter((g) => g.kind === "via")
        .map((g) => g.displayName);
    expect(offered(column("id", "integer"))).toEqual(["Product", "User"]);
    expect(offered(column("id", "decimal"))).toEqual(["User"]);
    expect(offered(column("id", "string"))).toEqual(["User"]);
    expect(offered(undefined)).toEqual(["User"]);
  });

  it("offers a summarized stage's outputs to its sort", () => {
    const query = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const groups = scope(query, 0, "orderBy", metadata);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.columns.map((c) => c.ref)).toEqual([
      { type: "output", name: "status" },
      { type: "output", name: "count" },
    ]);
  });
});

group("sentence", () => {
  it("reads a question as editable parts", () => {
    const query = ordersQuery({
      filters: [call("=", [col("status"), lit("Paid")])],
      breakouts: [
        {
          name: "created_at_month",
          expr: call("time-bucket", [col("created_at")], { unit: "month" }),
        },
        { name: "category", expr: col("category", { via: ["product_id"] }) },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
      orderBy: [{ by: { type: "output", name: "sum_total" }, direction: "desc" }],
    });
    const parts = sentence(query, metadata);
    expect(parts.map((part) => part.text).join(" ")).toBe(
      "Sum of Total from Orders by Created at: Month and Product → Category where Status is Paid , sorted by Sum of Total, largest first",
    );
    expect(
      parts.filter((part) => part.kind !== "text").map((part) => [part.kind, part.path]),
    ).toEqual([
      ["measure", "stages[0].aggregations[0]"],
      ["source", "source"],
      ["grouping", "stages[0].breakouts[0]"],
      ["grouping", "stages[0].breakouts[1]"],
      ["filter", "stages[0].filters[0]"],
      ["sort", "stages[0].orderBy[0]"],
    ]);
  });

  it("reads later stages, limits, and unaggregated questions", () => {
    const text = (query: Parameters<typeof sentence>[0]) =>
      sentence(query, metadata)
        .map((part) => part.text)
        .join(" ");
    expect(
      text(
        ordersQuery({
          filters: [
            call("time-relative", [col("created_at")], {
              direction: "last",
              amount: 30,
              unit: "day",
              includeCurrent: false,
            }),
          ],
          limit: 10,
        }),
      ),
    ).toBe("Orders where Created at is in the previous 30 days , any 10 rows");
    expect(
      text(ordersQuery({ orderBy: [{ by: col("total"), direction: "desc" }], limit: 10 })),
    ).toBe("Orders , sorted by Total, largest first , first 10 rows");
    expect(
      text(
        ordersQuery(
          {
            aggregations: [{ name: "count", expr: call("count", []) }],
            breakouts: [{ name: "status", expr: col("status") }],
          },
          { filters: [call(">", [col("count"), lit(1000)])] },
        ),
      ),
    ).toBe("Count from Orders by Status , keeping rows where Count is more than 1,000");
  });

  it("says which rows a limit takes: the first in an order, any in none", () => {
    const limits = (query: Parameters<typeof sentence>[0]) =>
      sentence(query, metadata)
        .filter((part) => part.kind === "limit")
        .map((part) => part.text);
    const count = { aggregations: [{ name: "count", expr: call("count", []) }] };
    const statuses = { breakouts: [{ name: "status", expr: col("status") }] };
    const byStatus = { ...count, ...statuses };
    // A summary with no sort is sorted by its groupings, a limit or not; groupings
    // alone with a limit of their own are any groups.
    expect(limits(ordersQuery({ ...byStatus, limit: 5 }))).toEqual(["first 5 rows"]);
    expect(limits(ordersQuery({ ...statuses, limit: 5 }))).toEqual(["any 5 rows"]);
    expect(limits(ordersQuery(statuses, { limit: 3 }))).toEqual(["first 3 rows"]);
    expect(limits(ordersQuery({ ...count, limit: 1 }))).toEqual(["first row"]);
    expect(
      limits(
        ordersQuery({
          ...byStatus,
          orderBy: [{ by: { type: "output", name: "count" }, direction: "desc" }],
          limit: 5,
        }),
      ),
    ).toEqual(["first 5 rows"]);
    // A later step that only narrows keeps the order of the one before, or its lack of one.
    expect(limits(ordersQuery(byStatus, { limit: 3 }))).toEqual(["first 3 rows"]);
    expect(limits(ordersQuery({ limit: 1 }))).toEqual(["any row"]);
    expect(
      limits(ordersQuery({ orderBy: [{ by: col("total"), direction: "asc" }] }, { limit: 3 })),
    ).toEqual(["first 3 rows"]);
    expect(limits(ordersQuery({ ...byStatus, limit: 10 }, { limit: 3 }))).toEqual([
      "first 10 rows",
      "first 3 rows",
    ]);
    expect(limits(ordersQuery({ ...statuses, limit: 10 }, { limit: 3 }))).toEqual([
      "any 10 rows",
      "any 3 rows",
    ]);
  });

  it("says which rows a query returns: in an order, or some rows, of the table where it is read whole", () => {
    const rows = (query: Parameters<typeof describeRows>[0]) => describeRows(query, metadata).order;
    const count = { aggregations: [{ name: "count", expr: call("count", []) }] };
    const statuses = { breakouts: [{ name: "status", expr: col("status") }] };
    expect(rows(ordersQuery({ ...count, ...statuses, limit: 12 }))).toBe("sorted");
    expect(rows(ordersQuery({ ...count, limit: 1 }))).toBe("sorted");
    expect(rows(ordersQuery({ ...statuses, limit: 12 }))).toBe("none");
    expect(rows(ordersQuery({ limit: 12 }))).toBe("none");
    expect(describeRows(ordersQuery({ limit: 12 }), metadata)).toMatchObject({
      whole: { table: { table: "orders" } },
    });
    expect(describeRows(ordersQuery({ ...statuses, limit: 12 }), metadata)).toEqual({
      order: "none",
    });
  });

  it("says which answers are a table whole: every row of it once, as a table reads them on", () => {
    const whole = (stage: Parameters<typeof ordersQuery>[0]) =>
      wholeTable(resolve(ordersQuery(stage), metadata))?.table.table ?? null;
    expect(whole({})).toBe("orders");
    // Which columns, and in which order, leave every row.
    expect(whole({ fields: [col("id"), col("status")] })).toBe("orders");
    expect(whole({ orderBy: [{ by: col("total"), direction: "desc" }] })).toBe("orders");
    // A filter, the question's, a dashboard's, or a drill's alike; a summary; a limit; a join.
    expect(whole({ filters: [call("=", [col("status"), lit("paid")])] })).toBeNull();
    expect(whole({ breakouts: [{ name: "status", expr: col("status") }] })).toBeNull();
    expect(whole({ aggregations: [{ name: "count", expr: call("count", []) }] })).toBeNull();
    expect(whole({ limit: 12 })).toBeNull();
    expect(
      whole({
        joins: [
          {
            alias: "people",
            source: { type: "table", schema: "public", table: "people" },
            strategy: "left",
            on: call("=", [col("user_id"), col("id", { join: "people" })]),
          },
        ],
      }),
    ).toBeNull();
    // A later step.
    const twoSteps = ordersQuery({});
    expect(wholeTable(resolve({ ...twoSteps, stages: [{}, {}] }, metadata))).toBeUndefined();
  });

  it("writes filters in words", () => {
    const words = (filter: Parameters<typeof call>[1][number]) =>
      filterText(resolve(ordersQuery({ filters: [filter] }), metadata).stages[0]!.filters[0]!);
    expect(words(call("in", [col("status"), lit("paid"), lit("pending"), lit("refunded")]))).toBe(
      "Status is paid, pending, or refunded",
    );
    expect(words(call("is-empty", [col("status")]))).toBe("Status is empty");
    expect(words(call(">", [col("created_at"), lit("2026-03-01", "date")]))).toBe(
      "Created at is after March 1, 2026",
    );
    expect(
      words(
        call("=", [
          call("time-bucket", [col("created_at")], { unit: "month" }),
          lit("2026-03-01", "date"),
        ]),
      ),
    ).toBe("Created at: Month is March 2026");
    expect(words(call("contains", [col("status"), lit("PA")], { caseSensitive: true }))).toBe(
      "Status contains PA (case sensitive)",
    );
    expect(
      words(call("time-range", [col("created_at"), lit("2026-01-01", "date"), lit(null)])),
    ).toBe("Created at is on or after January 1, 2026");
    expect(words(call("between", [col("total"), lit(1), lit(10)]))).toBe(
      "Total is between 1 and 10",
    );
    expect(
      words(call("or", [call("=", [col("quantity"), lit(1)]), call("is-null", [col("quantity")])])),
    ).toBe("Quantity is 1 or Quantity is missing");
  });
});

group("listings", () => {
  it("lists operators for a column's type", () => {
    expect(operatorsFor("string").map((o) => o.fn)).toEqual([
      "=",
      "!=",
      "in",
      "not-in",
      "is-null",
      "not-null",
      "is-empty",
      "not-empty",
      "contains",
      "starts-with",
      "ends-with",
    ]);
    expect(operatorsFor("datetime").find((o) => o.fn === "<")?.label).toBe("is before");
    expect(operatorsFor("boolean").map((o) => o.fn)).toEqual([
      "=",
      "!=",
      "in",
      "not-in",
      "is-null",
      "not-null",
    ]);
  });

  it("lists functions by type, kind, and what a dialect supports", () => {
    const aggregates = functionsFor({ type: "decimal", kind: "aggregate" }).map((f) => f.name);
    expect(aggregates).toContain("sum");
    expect(aggregates).toContain("median");
    expect(aggregates).not.toContain("count-if");
    expect(functionsFor({ type: "string", kind: "aggregate" }).map((f) => f.name)).not.toContain(
      "sum",
    );
    const supported = functionsFor({ kind: "aggregate", supports: new Set(["count", "sum"]) }).map(
      (f) => f.name,
    );
    expect(supported).toEqual(["count", "sum"]);
  });
});

group("names", () => {
  it("makes names from expressions and display names", () => {
    expect(suggestName(call("sum", [col("total")]))).toBe("sum_total");
    expect(suggestName(call("count", []))).toBe("count");
    expect(suggestName(call("count-distinct", [col("user_id")]))).toBe("count_distinct_user_id");
    expect(suggestName(call("time-bucket", [col("created_at")], { unit: "month" }))).toBe(
      "created_at_month",
    );
    expect(suggestName(col("category", { via: ["product_id"] }))).toBe("category");
    expect(suggestName(lit(1), "Profit margin %")).toBe("profit_margin");
    expect(suggestName(call("+", [col("a"), col("b")]))).toBe("expression");
    expect(slugify("2nd Quarter")).toBe("_2nd_quarter");
    expect(slugify("Ünïcode Größe")).toBe("unicode_gro_e");
    expect(slugify("")).toBe("column");
    expect(uniqueName("count", new Set(["count", "count_2"]))).toBe("count_3");
  });
});

group("withQuestions", () => {
  it("names other questions in a query's source and joins, and leaves the rest", () => {
    const join = {
      alias: "q",
      source: { type: "question" as const, questionId: QUESTION },
      strategy: "left" as const,
      on: call("=", [col("id"), col("category", { join: "q" })]),
    };
    const table = {
      ...join,
      alias: "p",
      source: { type: "table" as const, schema: "public", table: "products" },
    };
    const other = "0197a000-0000-7000-8000-00000000c0f1";
    const query = {
      ...ordersQuery({ joins: [join, table], filters: [call(">", [col("id"), lit(1)])] }),
      source: { type: "question" as const, questionId: QUESTION },
    };
    expect(withQuestions(query, new Map([[QUESTION, other]]))).toEqual({
      ...query,
      source: { type: "question", questionId: other },
      stages: [
        {
          ...query.stages[0],
          joins: [{ ...join, source: { type: "question", questionId: other } }, table],
        },
      ],
    });
    expect(withQuestions(query, new Map([[other, QUESTION]]))).toEqual(query);
  });
});

group("requiredMetadata", () => {
  it("lists tables and questions, and tables reached through keys when metadata is given", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "q",
          source: { type: "question", questionId: QUESTION },
          strategy: "left",
          on: call("=", [col("id"), col("category", { join: "q" })]),
        },
      ],
      filters: [call("=", [col("country", { via: ["product_id", "vendor_id"] }), lit("US")])],
    });
    expect(requiredMetadata(query)).toEqual({
      tables: [{ schema: "public", table: "orders" }],
      questions: [QUESTION],
      sources: [],
    });
    expect(requiredMetadata(query, metadata).tables).toEqual([
      { schema: "public", table: "orders" },
      { schema: "public", table: "products" },
      { schema: "public", table: "vendors" },
    ]);
    expect(
      requiredMetadata({
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: DATASOURCE,
        text: "select 1 where {{f}}",
        tags: [
          {
            name: "f",
            kind: "field-filter",
            type: "date-range",
            field: { schema: "public", table: "orders", column: "created_at" },
          },
        ],
      }),
    ).toEqual({ tables: [{ schema: "public", table: "orders" }], questions: [], sources: [] });
  });

  it("is used with custom columns that read foreign keys too", () => {
    const query = ordersQuery({ custom: [{ name: "c", expr: col("name", { via: ["user_id"] }) }] });
    expect(requiredMetadata(query, metadata).tables.map((t) => t.table)).toEqual([
      "orders",
      "people",
    ]);
    expect(
      resolve(ordersQuery({ filters: [call("=", [custom("nope"), lit(1)])] }), metadata)
        .diagnostics[0]?.code,
    ).toBe("unknown-custom");
  });
});
