import {
  type ColumnExpr,
  call,
  col,
  custom,
  lit,
  metadataFrom,
  type QueryColumn,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_FUNCTIONS,
  choiceFields,
  createFunctionRegistry,
  define,
  fieldPath,
  filterDestination,
  outputFields,
  param,
  resolve,
  rowFields,
  withFilterTargets,
} from "../src/index.ts";
import { column, DATASOURCE, metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const field = (table: string, column: string, role: "value" | "used" = "value") => ({
  role,
  datasourceId: DATASOURCE,
  schema: "public",
  table,
  column,
});

it("names the step, saved output, SQL variable and segments of a filter path", () => {
  const query = {
    ...ordersQuery({}, {}),
    source: { type: "question" as const, questionId: QUESTION },
  };
  const destination = (stage: number) => {
    const target = { type: "column" as const, column: col("sum_total"), stage };
    return filterDestination(target, resolve(withFilterTargets(query, [target]), metadata));
  };
  expect(destination(0).label).toBe("Step 1 · Revenue by category → Sum of Total");
  expect(destination(1).label).toBe("Step 2 · Sum of Total");
  expect(filterDestination({ type: "tag", name: "city" }).label).toBe("{{city}}");
  expect(fieldPath({ schema: null, table: "public.orders", column: "region" })).toBe(
    '"public.orders".region',
  );
  expect(fieldPath({ schema: "public", table: "orders", column: "region" })).toBe(
    "public.orders.region",
  );
});

it("tells a SQL output by its heading and its place, never by a name Novi made", () => {
  const key = (letter: string) => `__novi_${letter.repeat(32)}_${"c".repeat(32)}_amount`;
  const info = metadataFrom([], {
    [QUESTION]: {
      name: "Activity",
      columns: ["a", "b"].map(
        (letter): QueryColumn => ({
          name: key(letter),
          displayName: "Amount",
          reportedName: "Amount",
          kind: "raw",
          role: "measure",
          baseType: "integer",
        }),
      ),
    },
  });
  const query = {
    ...ordersQuery({}),
    source: { type: "question" as const, questionId: QUESTION },
  };
  const target = { type: "column" as const, column: col(key("b")), stage: 0 };
  const { label, direct } = filterDestination(
    target,
    resolve(withFilterTargets(query, [target]), info),
  );
  expect(label).not.toContain("__novi_");
  expect(label).toBe("Activity → Amount, 2nd");
  expect(direct).toBe(false);
});

describe("two columns that would print one destination", () => {
  const city = (name: string, displayName = "City") => column(name, "string", { displayName });
  const people = {
    schema: "public",
    name: "people",
    displayName: "People",
    columns: [
      column("id", "integer", { primaryKey: true }),
      column("name", "string"),
      city("home_city"),
      city("work_city"),
    ],
  };
  const trips = {
    schema: "public",
    name: "trips",
    displayName: "Trips",
    columns: [
      column("id", "integer", { primaryKey: true }),
      column("name", "string"),
      column("user_id", "integer", {
        foreignKey: { schema: "public", table: "people", column: "id" },
      }),
      city("origin"),
      city("destination"),
    ],
  };
  const key = (letter: string) => `__novi_${letter.repeat(32)}_${"c".repeat(32)}_amount`;
  const output = (name: string, displayName: string): QueryColumn => ({
    name,
    displayName,
    kind: "raw",
    role: "dimension",
    baseType: "string",
  });
  /** The destination of each column, for a filter on the first step of `trips` or of a question. */
  const labels = (
    stage: Stage,
    columns: ColumnExpr[],
    { tables = [people, trips], question = [] as QueryColumn[], from = "trips" } = {},
  ) => {
    const info = metadataFrom(tables, { [QUESTION]: { name: "buyer", columns: question } });
    const query: StructuredQuery = {
      ...ordersQuery(stage),
      source:
        from === "question"
          ? { type: "question", questionId: QUESTION }
          : { type: "table", schema: "public", table: from },
    };
    return columns.map((ref) => {
      const target = { type: "column" as const, stage: 0, column: ref };
      const resolved = resolve(withFilterTargets(query, [target]), info);
      expect(resolved.diagnostics).toEqual([]);
      return filterDestination(target, resolved).label;
    });
  };
  const joined = (source: NonNullable<Stage["joins"]>[number]["source"], on: string): Stage => ({
    joins: [
      {
        alias: "buyer",
        source,
        strategy: "left",
        on: call("=", [col(on), col(on === "user_id" ? "id" : on, { join: "buyer" })]),
      },
    ],
  });
  const buyers = joined({ type: "table", schema: "public", table: "people" }, "user_id");

  it("are told by the name the database wrote, in the table, a join and a lookup alike", () => {
    expect(
      labels(buyers, [
        col("origin"),
        col("destination"),
        col("home_city", { join: "buyer" }),
        col("work_city", { join: "buyer" }),
        col("home_city", { via: ["user_id"] }),
        col("work_city", { via: ["user_id"] }),
      ]),
    ).toEqual([
      "City (origin)",
      "City (destination)",
      "buyer → City (home_city)",
      "buyer → City (work_city)",
      "via user_id → City (home_city)",
      "via user_id → City (work_city)",
    ]);
  });

  it("are told apart in a join or a lookup whose headings the table itself does not have", () => {
    const bookings = {
      ...trips,
      name: "bookings",
      columns: trips.columns.filter((each) => each.displayName !== "City"),
    };
    expect(
      labels(
        buyers,
        [
          col("home_city", { join: "buyer" }),
          col("work_city", { join: "buyer" }),
          col("home_city", { via: ["user_id"] }),
          col("work_city", { via: ["user_id"] }),
        ],
        { tables: [people, bookings], from: "bookings" },
      ),
    ).toEqual([
      "buyer → City (home_city)",
      "buyer → City (work_city)",
      "via user_id → City (home_city)",
      "via user_id → City (work_city)",
    ]);
    // Headings the table repeats say nothing of the one the join has.
    const oneCity = {
      ...people,
      columns: people.columns.filter((each) => each.name !== "work_city"),
    };
    expect(
      labels(buyers, [col("home_city", { join: "buyer" })], { tables: [oneCity, trips] }),
    ).toEqual(["buyer → City"]);
  });

  it.each([
    ["a non-breaking blank", "Home City", "Home\u00a0City"],
    ["a joiner", "City", "City\u200d"],
  ])("are told apart where only %s makes them differ", (_, one, other) => {
    const places = (names: [string, string]) => ({
      ...people,
      columns: [...people.columns.slice(0, 2), city(names[0], one), city(names[1], other)],
    });
    const at = (names: [string, string]) => [
      col(names[0], { join: "buyer" }),
      col(names[1], { join: "buyer" }),
      col(names[0], { via: ["user_id"] }),
      col(names[1], { via: ["user_id"] }),
    ];
    // Under headings that look the same, the names the database wrote.
    const written: [string, string] = ["home_city", "work_city"];
    expect(labels(buyers, at(written), { tables: [places(written), trips] })).toEqual([
      `buyer → ${one} (home_city)`,
      `buyer → ${other} (work_city)`,
      `via user_id → ${one} (home_city)`,
      `via user_id → ${other} (work_city)`,
    ]);
    // Names that look the same say nothing, so the place does, and each stays as it is written.
    const same: [string, string] = [one, other];
    const placed = labels(buyers, at(same), { tables: [places(same), trips] });
    expect(new Set(placed.map((label) => label.replace(/\u200d|\u00a0/g, ""))).size).toBe(4);
    for (const [i, label] of placed.entries()) {
      expect(label).toContain(` → ${i % 2 ? other : one}, `);
      expect(label).toMatch(/, \d+(st|nd|rd|th)$/);
    }
    const listed = {
      ...trips,
      columns: [column("id", "integer"), city(one, one), city(other, other)],
    };
    expect(labels({}, [col(one), col(other)], { tables: [listed] })).toEqual([
      `${one}, 2nd`,
      `${other}, 3rd`,
    ]);
  });

  it("stay short where the join or the lookup already tells them apart", () => {
    expect(
      labels(buyers, [
        col("name"),
        col("name", { join: "buyer" }),
        col("name", { via: ["user_id"] }),
      ]),
    ).toEqual(["Name", "buyer → Name", "via user_id → Name"]);
  });

  it("are told by place in a joined SQL question, whose names Novi made", () => {
    const question = [
      output("name", "Name"),
      output(key("a"), "Amount"),
      output(key("b"), "Amount"),
    ];
    const found = labels(
      joined({ type: "question", questionId: QUESTION }, "name"),
      [col(key("a"), { join: "buyer" }), col(key("b"), { join: "buyer" })],
      { question },
    );
    expect(found).toEqual(["buyer → buyer → Amount, 2nd", "buyer → buyer → Amount, 3rd"]);
  });

  it("are told apart where the roads to them read alike, or a heading reads like a made label", () => {
    // A saved question and a joined table both called "buyer", each with a column of one name.
    const roads = labels(
      joined({ type: "table", schema: "public", table: "people" }, "name"),
      [col("home_city"), col("home_city", { join: "buyer" })],
      { from: "question", question: [output("name", "Name"), output("home_city", "City")] },
    );
    expect(new Set(roads).size).toBe(2);
    for (const label of roads) expect(label).toMatch(/^buyer → City \(home_city\), \d/);
    const lookalike = {
      ...trips,
      columns: [...trips.columns, city("spelled", "City (origin)")],
    };
    const headings = labels({}, [col("origin"), col("destination"), col("spelled")], {
      tables: [people, lookalike],
    });
    expect(new Set(headings).size).toBe(3);
  });
});

it("traces renamed outputs through joins, multiple inputs, custom columns and stages", () => {
  const query = ordersQuery(
    {
      joins: [
        {
          alias: "buyer",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "buyer" })]),
        },
      ],
      custom: [{ name: "cost", expr: call("*", [col("total"), col("quantity")]) }],
      fields: [col("name", { join: "buyer" }), custom("cost")],
      filters: [call("=", [col("status"), lit("Paid")])],
    },
    {
      breakouts: [{ name: "client", expr: call("lower", [col("buyer__name")]) }],
      aggregations: [
        { name: "revenue", expr: call("sum", [col("cost")]) },
        { name: "orders", expr: call("count", []) },
      ],
    },
  );
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  expect(
    outputFields(resolved).map(({ calculation, ...rest }) => [rest, calculation?.words]),
  ).toEqual([
    [{ name: "client", fields: [field("people", "name")] }, "lowercase People → Name"],
    [
      { name: "revenue", fields: [field("orders", "total"), field("orders", "quantity")] },
      "Sum of Cost",
    ],
    [{ name: "orders", fields: [] }, "Count"],
  ]);
});

it("traces a question's output and a filter choice back to the fields the saved calculation reads", () => {
  const source = resolve(
    ordersQuery({
      breakouts: [{ name: "category", expr: col("category", { via: ["product_id"] }) }],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    }),
    metadata,
  );
  const target = { type: "column" as const, stage: 0, column: col("sum_total") };
  const query = withFilterTargets(
    {
      ...ordersQuery({ fields: [col("category")] }),
      source: { type: "question", questionId: QUESTION },
    },
    [target],
  );
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  const lookup = (id: string) => (id === QUESTION ? source : undefined);
  expect(outputFields(resolved, lookup)).toEqual([
    { name: "category", fields: [field("products", "category")] },
  ]);
  expect(choiceFields(resolved, target, lookup)).toEqual([field("orders", "total")]);
});

it("says what an output calculates through steps and saved questions, and nothing of a renamed field", () => {
  const source = resolve(
    ordersQuery({
      custom: [
        { name: "place", expr: col("status") },
        { name: "shouted", expr: call("upper", [col("status")]) },
      ],
      fields: [col("total"), custom("place"), custom("shouted")],
    }),
    metadata,
  );
  const columns = source.stages.at(-1)?.outputs.map((output) => output.column) ?? [];
  const info = metadataFrom([], { [QUESTION]: { name: "Orders", columns } });
  const from = { type: "question" as const, questionId: QUESTION };
  const words = (...stages: Stage[]) => {
    const resolved = resolve({ ...ordersQuery(...stages), source: from }, info);
    expect(resolved.diagnostics).toEqual([]);
    return outputFields(resolved, (id) => (id === QUESTION ? source : undefined)).map((output) => [
      output.name,
      output.calculation?.words,
    ]);
  };
  expect(words({})).toEqual([
    ["total", undefined],
    ["place", undefined],
    ["shouted", "uppercase Status"],
  ]);
  expect(
    words(
      {
        breakouts: [{ name: "status", expr: col("place") }],
        aggregations: [
          { name: "total", expr: call("sum", [col("total")]) },
          { name: "orders", expr: call("count", [col("total")]) },
        ],
      },
      { fields: [col("orders"), col("total"), col("status")] },
    ),
  ).toEqual([
    ["orders", "Count of Total"],
    ["total", "Sum of Total"],
    ["status", undefined],
  ]);
});

it("separates returned branches and fallbacks from conditions and computed arguments", () => {
  const positive = call(">", [col("quantity"), lit(0)]);
  const customColumns = [
    {
      name: "direct",
      expr: call("case", [col("active", { via: ["user_id"] }), col("status"), lit("unused")]),
    },
    { name: "label", expr: call("case", [positive, col("status"), lit("unpaid")]) },
    { name: "fallback", expr: call("coalesce", [lit("first"), col("note")]) },
    { name: "otherwise", expr: call("case", [positive, lit("paid"), col("status")]) },
    { name: "mixed", expr: call("coalesce", [call("upper", [col("status")]), col("note")]) },
    { name: "spelling", expr: call("concat", [col("status"), lit("!")]) },
    { name: "converted", expr: call("to-text", [col("quantity")]) },
    { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
    { name: "test", expr: positive },
    { name: "area", expr: call("*", [col("quantity"), col("total")]) },
  ];
  const resolved = resolve(
    ordersQuery({ custom: customColumns, fields: customColumns.map((c) => custom(c.name)) }),
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  expect(rowFields(resolved)).toEqual(
    expect.arrayContaining([field("orders", "user_id", "used"), field("people", "id", "used")]),
  );
  expect(outputFields(resolved).map((o) => o.fields.map((f) => [f.column, f.role]))).toEqual([
    [
      ["active", "used"],
      ["status", "value"],
    ],
    [
      ["quantity", "used"],
      ["status", "value"],
    ],
    [["note", "used"]],
    [
      ["quantity", "used"],
      ["status", "value"],
    ],
    [
      ["status", "value"],
      ["note", "value"],
    ],
    [["status", "value"]],
    [["quantity", "value"]],
    [["created_at", "value"]],
    [["quantity", "used"]],
    [
      ["quantity", "value"],
      ["total", "value"],
    ],
  ]);
});

const identity = define({
  name: "identity",
  displayName: "Identity",
  category: "text",
  description: "Returns the word.",
  params: [param("word", "string")],
  returns: "same",
  expandsTo: ["coalesce"],
  expand: (expr, build) => build.call("coalesce", [...expr.args, ...expr.args]),
});
const functions = createFunctionRegistry([...BUILTIN_FUNCTIONS, identity]);
const word = col("status");
const amount = col("quantity");
const positive = call(">", [amount, lit(0)]);
it.each([
  [call("identity", [word]), "value"],
  [call("concat", [word]), "value"],
  [call("substring", [word, lit(1), lit(3)]), "value"],
  [call("upper", [word]), "value"],
  [call("round", [amount]), "value"],
  [call("bin", [amount], { width: 1 }), "value"],
  [call("to-text", [amount]), "value"],
  [call("time-bucket", [col("created_at")], { unit: "month" }), "value"],
  [call("starts-with", [word, lit("a")]), "used"],
  [call("not", [positive]), "used"],
  [positive, "used"],
  [call("case", [lit(false), word, lit("other")]), "used"],
  [call("case", [lit(true), lit("first"), lit(true), word, word]), "used"],
  [call("case", [lit(false), lit("first"), word]), "value"],
  [call("coalesce", [lit("fixed"), word]), "used"],
  [call("coalesce", [lit(""), word]), "used"],
  [call("coalesce", [lit(null), word]), "value"],
] as const)(
  "traces %j as a possible value or only a dependency in both results and choices",
  (expr, role) => {
    const query = ordersQuery({ custom: [{ name: "label", expr }], fields: [custom("label")] });
    const target = { type: "column" as const, stage: 0, column: custom("label") };
    const result = resolve(query, metadata, { functions });
    const wired = resolve(withFilterTargets(query, [target]), metadata, { functions });
    expect(
      [...result.diagnostics, ...wired.diagnostics].filter((d) => d.severity === "error"),
    ).toEqual([]);
    const fields = outputFields(result)[0]?.fields;
    expect(fields?.map((f) => f.role)).toEqual([role]);
    expect(choiceFields(wired, target)).toEqual(fields);
  },
);

it.each([false, true])("keeps the input of a conditional sum with a literal %s test", (take) => {
  const resolved = resolve(
    ordersQuery({
      aggregations: [{ name: "amount", expr: call("sum-if", [amount, lit(take)]) }],
    }),
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  expect(outputFields(resolved)[0]?.fields).toEqual([
    field("orders", "quantity", take ? "value" : "used"),
  ]);
});

it("carries possible aggregate values through a later stage, excluding counts and conditions", () => {
  const names = [
    "min",
    "max",
    "sum",
    "avg",
    "median",
    "stddev",
    "variance",
    "percentile",
    "count",
    "count-distinct",
    "approx-distinct",
    "count-if",
    "share",
    "sum-if",
  ];
  const condition = col("active", { via: ["user_id"] });
  const resolved = resolve(
    ordersQuery(
      {
        aggregations: names.map((name) => ({
          name: name.replace("-", "_"),
          expr: call(
            name,
            name === "sum-if"
              ? [amount, condition]
              : [name === "share" || name === "count-if" ? condition : amount],
            name === "percentile" ? { p: 0 } : undefined,
          ),
        })),
      },
      { fields: names.map((name) => col(name.replace("-", "_"))) },
    ),
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  expect(outputFields(resolved).map((o) => o.fields.map((f) => f.role))).toEqual([
    ...Array.from({ length: 8 }, () => ["value"]),
    ...Array.from({ length: 5 }, () => ["used"]),
    ["value", "used"],
  ]);
});

it("follows matching, filtering and ordering in a saved source without assigning them to displayed values", () => {
  const source = resolve(
    ordersQuery({
      joins: [
        {
          alias: "buyer",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "buyer" })]),
        },
      ],
      fields: [col("status")],
      filters: [call(">", [col("quantity"), lit(0)])],
      orderBy: [{ by: col("total"), direction: "desc" }],
      limit: 3,
    }),
    metadata,
  );
  expect(source.diagnostics).toEqual([]);
  const resolved = resolve(
    { ...ordersQuery({}), source: { type: "question", questionId: QUESTION } },
    metadata,
  );
  const lookup = (id: string) => (id === QUESTION ? source : undefined);
  expect(rowFields(resolved, lookup)).toEqual(
    expect.arrayContaining([
      field("orders", "user_id", "used"),
      field("people", "id", "used"),
      field("orders", "quantity", "used"),
      field("orders", "total", "used"),
    ]),
  );
  const target = { type: "column" as const, stage: 0, column: col("status") };
  expect(
    choiceFields(
      resolve(withFilterTargets(ordersQuery({ fields: [col("id")] }), [target]), metadata),
      target,
    ),
  ).toEqual([field("orders", "status")]);
});
