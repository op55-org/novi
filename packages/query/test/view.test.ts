import type { Expr, QueryColumn, StructuredQuery, TableView } from "@novi/core";
import { call, col, lit, metadataFrom, TABLE_VIEW_VERSION } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  isViewRefusal,
  outputColumns,
  PLACE_COMPARE,
  PLACE_TEXT,
  type Place,
  placeAfter,
  placeCondition,
  type ReadingOrder,
  type ResolvedQuery,
  readingOrder,
  resolve,
  resultKey,
  VIEW_SOURCE,
  type ViewEngine,
  viewProblem,
  windowQuery,
  windowResolveOptions,
} from "../src/index.ts";
import { DATASOURCE, metadata, ordersQuery, QUESTION } from "./fixtures.ts";

const resolved = (query: StructuredQuery): ResolvedQuery => {
  const result = resolve(query, metadata);
  expect(result.diagnostics).toEqual([]);
  return result;
};

const view = (more: Partial<TableView> = {}): TableView => ({
  version: TABLE_VIEW_VERSION,
  sort: [],
  ...more,
});

/** An engine whose text order is total and which reads no table in an order for nothing. */
const ENGINE: ViewEngine = { freeOrder: () => [], textOrderTotal: true };

const orderOf = (
  query: StructuredQuery,
  of: TableView,
  engine: ViewEngine = ENGINE,
  unconditioned = true,
) => {
  const question = resolved(query);
  return readingOrder(
    { resolved: question, columns: outputColumns(question), unconditioned },
    of,
    engine,
  );
};

const codeOf = (value: unknown) => (isViewRefusal(value) ? value.code : "read");

const nativeColumn = (name: string, baseType: QueryColumn["baseType"]): QueryColumn => ({
  name,
  displayName: name,
  baseType,
  kind: "raw",
  role: "dimension",
});

describe("what a view may ask of an answer's columns", () => {
  const columns = outputColumns(resolved(ordersQuery()));

  it("takes a sort, groups, and totals of columns the answer has, of types that do what is asked", () => {
    expect(
      viewProblem(
        view({
          sort: [{ column: "total", direction: "desc" }],
          groups: {
            by: [{ kind: "value", column: "status" }],
            aggregates: [
              { name: "revenue", of: { kind: "column", function: "sum", column: "total" } },
              { name: "orders", of: { kind: "rows" } },
              { name: "latest", of: { kind: "column", function: "max", column: "created_at" } },
            ],
            sort: [{ by: { kind: "aggregate", name: "revenue" }, direction: "desc" }],
          },
          totals: [{ name: "revenue", of: { kind: "column", function: "sum", column: "total" } }],
        }),
        columns,
      ),
    ).toBeNull();
  });

  it("refuses a column the answer does not have, naming it", () => {
    const problem = viewProblem(view({ sort: [{ column: "secret", direction: "asc" }] }), columns);
    expect(problem).toMatchObject({ code: "invalid" });
    expect(problem?.message).toContain("secret");
    expect(
      viewProblem(
        view({ totals: [{ name: "n", of: { kind: "column", function: "sum", column: "nope" } }] }),
        columns,
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("refuses to sort or group a column of a type the database does not order", () => {
    const answer = [...columns, nativeColumn("payload", "json")];
    expect(
      viewProblem(view({ sort: [{ column: "payload", direction: "asc" }] }), answer),
    ).toMatchObject({ code: "invalid" });
    expect(
      viewProblem(
        view({ groups: { by: [{ kind: "value", column: "payload" }], aggregates: [], sort: [] } }),
        answer,
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("groups a time only by its period, which the question gives it", () => {
    const by = (column: string): TableView =>
      view({ groups: { by: [{ kind: "value", column }], aggregates: [], sort: [] } });
    expect(viewProblem(by("created_at"), columns)?.message).toContain("by a period");
    const monthly = outputColumns(
      resolved(
        ordersQuery({
          breakouts: [
            {
              name: "month",
              expr: call("time-bucket", [col("created_at")], { unit: "month" }),
            },
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        }),
      ),
    );
    expect(viewProblem(by("month"), monthly)).toBeNull();
  });

  it("totals a question's own measure only where its values add up", () => {
    const summary = outputColumns(
      resolved(
        ordersQuery({
          breakouts: [{ name: "status", expr: col("status") }],
          aggregations: [
            { name: "revenue", expr: call("sum", [col("total")]) },
            { name: "mean", expr: call("avg", [col("total")]) },
          ],
        }),
      ),
    );
    const sum = (column: string): TableView =>
      view({ totals: [{ name: "t", of: { kind: "column", function: "sum", column } }] });
    expect(viewProblem(sum("revenue"), summary)).toBeNull();
    expect(viewProblem(sum("mean"), summary)).toMatchObject({ code: "invalid" });
    expect(viewProblem(sum("status"), summary)).toMatchObject({ code: "invalid" });
  });

  it("refuses an aggregate named as a window's own columns are, or named twice", () => {
    const rows = { kind: "rows" } as const;
    expect(viewProblem(view({ totals: [{ name: "__rows", of: rows }] }), columns)).toMatchObject({
      code: "invalid",
    });
    expect(
      viewProblem(
        view({
          totals: [
            { name: "n", of: rows },
            { name: "n", of: rows },
          ],
        }),
        columns,
      ),
    ).toMatchObject({ code: "invalid" });
  });

  it("refuses a groups' sort by a grouping or aggregate the view does not have", () => {
    const groups = (sort: NonNullable<TableView["groups"]>["sort"]): TableView =>
      view({ groups: { by: [{ kind: "value", column: "status" }], aggregates: [], sort } });
    expect(
      viewProblem(
        groups([{ by: { kind: "grouping", column: "total" }, direction: "asc" }]),
        columns,
      ),
    ).toMatchObject({ code: "invalid" });
    expect(
      viewProblem(groups([{ by: { kind: "aggregate", name: "nope" }, direction: "asc" }]), columns),
    ).toMatchObject({ code: "invalid" });
  });
});

describe("the order a reading's windows share", () => {
  it("is the view's sort, made total by the table's key", () => {
    expect(
      orderOf(ordersQuery(), view({ sort: [{ column: "status", direction: "desc" }] })),
    ).toEqual({
      keys: [
        { column: "status", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    });
  });

  it("is the question's own sort where the view has none", () => {
    const query = ordersQuery({ orderBy: [{ by: col("created_at"), direction: "desc" }] });
    expect(orderOf(query, view())).toEqual({
      keys: [
        { column: "created_at", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    });
  });

  it("is a summary's groupings, which order it where nothing else does", () => {
    const query = ordersQuery({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    expect(resultKey(resolved(query))).toEqual(["status"]);
    expect(orderOf(query, view())).toEqual({
      keys: [{ column: "status", direction: "asc" }],
      unique: true,
    });
    expect(orderOf(query, view({ sort: [{ column: "count", direction: "desc" }] }))).toEqual({
      keys: [
        { column: "count", direction: "desc" },
        { column: "status", direction: "asc" },
      ],
      unique: true,
    });
  });

  it("keeps a summary's groupings as the key of a step after it, which may be missing", () => {
    const query = ordersQuery(
      {
        breakouts: [{ name: "status", expr: col("status") }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
      { filters: [call(">", [col("count"), lit(1)])] },
    );
    expect(orderOf(query, view({ sort: [{ column: "count", direction: "desc" }] }))).toEqual({
      keys: [
        { column: "count", direction: "desc" },
        { column: "status", direction: "asc" },
      ],
      unique: true,
    });
  });

  it("is not added to a question that asked for none, unless the engine reads the whole table in it for nothing", () => {
    expect(codeOf(orderOf(ordersQuery(), view()))).toBe("no-order");
    const free: ViewEngine = { freeOrder: () => ["id"], textOrderTotal: true };
    expect(orderOf(ordersQuery(), view(), free)).toEqual({
      keys: [{ column: "id", direction: "asc" }],
      unique: true,
    });
    // A filter, or a row policy, makes it an order the statement pays for.
    const filtered = ordersQuery({ filters: [call("=", [col("status"), lit("paid")])] });
    expect(codeOf(orderOf(filtered, view(), free))).toBe("no-order");
    expect(codeOf(orderOf(ordersQuery(), view(), free, false))).toBe("no-order");
  });

  it("lists a group's rows in the key's order where the view groups and nothing else orders them", () => {
    const grouped = view({
      groups: { by: [{ kind: "value", column: "status" }], aggregates: [], sort: [] },
    });
    expect(orderOf(ordersQuery(), grouped)).toEqual({
      keys: [{ column: "id", direction: "asc", present: true }],
      unique: true,
    });
  });

  it("reads within a question's own limit where its sort decides which rows it keeps", () => {
    const sorted = ordersQuery({
      orderBy: [{ by: col("total"), direction: "desc" }],
      limit: 100,
    });
    expect(codeOf(orderOf(sorted, view({ sort: [{ column: "status", direction: "asc" }] })))).toBe(
      "read",
    );
    const some = ordersQuery({ limit: 100 });
    const refused = orderOf(some, view({ sort: [{ column: "status", direction: "asc" }] }));
    expect(codeOf(refused)).toBe("limited");
  });

  it("breaks ties by every other column where the answer has no key", () => {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: QUESTION },
      stages: [{}],
    };
    const order = orderOf(query, view({ sort: [{ column: "sum_total", direction: "desc" }] }));
    expect(order).toEqual({
      keys: [
        { column: "sum_total", direction: "desc" },
        { column: "category", direction: "asc" },
      ],
      unique: false,
    });
  });

  it("does not break ties by text where the engine compares text loosely", () => {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: QUESTION },
      stages: [{}],
    };
    const loose: ViewEngine = { freeOrder: () => [], textOrderTotal: false };
    const refused = orderOf(
      query,
      view({ sort: [{ column: "sum_total", direction: "desc" }] }),
      loose,
    );
    expect(codeOf(refused)).toBe("unsortable");
    // With a key, ties in text are told apart by the key.
    expect(
      codeOf(
        orderOf(ordersQuery(), view({ sort: [{ column: "status", direction: "asc" }] }), loose),
      ),
    ).toBe("read");
  });

  it("breaks ties in a question written in SQL by its columns, each of which must sort", () => {
    const columns = [nativeColumn("name", "string"), nativeColumn("n", "integer")];
    const subject = { resolved: null, columns, unconditioned: true };
    const sorted = view({ sort: [{ column: "n", direction: "desc" }] });
    expect(readingOrder(subject, sorted, ENGINE)).toEqual({
      keys: [
        { column: "n", direction: "desc" },
        { column: "name", direction: "asc" },
      ],
      unique: false,
    });
    expect(codeOf(readingOrder(subject, view(), ENGINE))).toBe("no-order");
    const withJson = { ...subject, columns: [...columns, nativeColumn("doc", "json")] };
    expect(codeOf(readingOrder(withJson, sorted, ENGINE))).toBe("unsortable");
  });
});

describe("places", () => {
  it("are after the last row, by every key where none is a time", () => {
    const rows = [
      ["a", 1],
      ["b", 2],
    ];
    expect(placeAfter(rows, ["string", "integer"], null, 0)).toEqual({
      values: ["b", 2],
      types: ["string", "integer"],
      equal: 1,
    });
  });

  it("stop at the first time, shown to its millisecond, and count the rows at it", () => {
    const rows = [
      [10, 1],
      [20, 2],
      [20, 3],
    ];
    expect(placeAfter(rows, ["datetime", "integer"], null, 0)).toEqual({
      values: [20],
      types: ["datetime"],
      equal: 2,
    });
  });

  it("count the rows of a run that began before the window", () => {
    const before: Place = { values: [20], types: ["datetime"], equal: 2 };
    const rows = [
      [20, 4],
      [20, 5],
    ];
    expect(placeAfter(rows, ["datetime", "integer"], before, 3)).toEqual({
      values: [20],
      types: ["datetime"],
      equal: 7,
    });
    // Past rows skipped from an earlier place, how many came before is not known.
    expect(placeAfter(rows, ["datetime", "integer"], null, 3)).toBeNull();
    expect(placeAfter([], ["integer"], null, 0)).toBeNull();
  });

  it("hold every key where times are as the engine wrote them, and count only rows alike in all", () => {
    const rows = [
      ["2026-01-01 00:00:00.000100+00", 1],
      ["2026-01-01 00:00:00.000200+00", 2],
      ["2026-01-01 00:00:00.000200+00", 3],
    ];
    expect(placeAfter(rows, ["datetime", "integer"], null, 0, true)).toEqual({
      values: ["2026-01-01 00:00:00.000200+00", 3],
      types: ["datetime", "integer"],
      equal: 1,
      exact: true,
    });
    // A place of the other kind is not counted on from.
    const shown: Place = { values: [20], types: ["datetime"], equal: 2 };
    expect(placeAfter([[20, 4]], ["datetime", "integer"], shown, 3, true)).toBeNull();
  });

  const OR = (...args: Expr[]) => call("or", args);
  const AND = (...args: Expr[]) => call("and", args);
  const missing = (name: string) => call("is-null", [col(name)]);

  it("of exact times compare a time with the engine's text of it", () => {
    const text = "2026-01-01 00:00:00.000200+00";
    const place: Place = {
      values: [text, 3],
      types: ["datetime", "integer"],
      equal: 1,
      exact: true,
    };
    const compare = (operator: string) => call(PLACE_COMPARE, [col("at"), lit(text)], { operator });
    expect(
      placeCondition(
        [
          { column: "at", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ],
        place,
      ),
    ).toEqual(
      OR(OR(compare("<"), missing("at")), AND(compare("="), call(">=", [col("id"), lit(3)]))),
    );
  });

  it("are reached by a condition in the order's directions, missing values last", () => {
    const place: Place = { values: [5, 7], types: ["integer", "integer"], equal: 1 };
    expect(
      placeCondition(
        [
          { column: "a", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ],
        place,
      ),
    ).toEqual(
      OR(
        OR(call("<", [col("a"), lit(5)]), missing("a")),
        AND(call("=", [col("a"), lit(5)]), call(">=", [col("id"), lit(7)])),
      ),
    );
  });

  it("at a missing value, reach only the missing", () => {
    const place: Place = { values: [null, 7], types: ["integer", "integer"], equal: 1 };
    expect(
      placeCondition(
        [
          { column: "a", direction: "asc" },
          { column: "id", direction: "asc", present: true },
        ],
        place,
      ),
    ).toEqual(AND(missing("a"), call(">=", [col("id"), lit(7)])));
  });

  it("order false before true ascending, and true before false descending", () => {
    const at = (value: boolean, direction: "asc" | "desc") =>
      placeCondition([{ column: "f", direction }], {
        values: [value],
        types: ["boolean"],
        equal: 1,
      });
    const is = (value: boolean) => call("=", [col("f"), lit(value)]);
    expect(at(true, "asc")).toEqual(OR(is(true), missing("f")));
    expect(at(false, "desc")).toEqual(OR(is(false), missing("f")));
    expect(at(false, "asc")).toEqual(OR(OR(is(false), is(true)), missing("f")));
  });

  it("are refused where a value is not of its type", () => {
    expect(
      placeCondition([{ column: "n", direction: "asc" }], {
        values: ["not a number"],
        types: ["integer"],
        equal: 1,
      }),
    ).toBeUndefined();
  });
});

describe("a window's query", () => {
  const question = resolved(ordersQuery());
  const columns = outputColumns(question);
  const sources = metadataFrom([], { [VIEW_SOURCE]: { name: "Orders", columns } });
  const order: ReadingOrder = {
    keys: [
      { column: "status", direction: "asc" },
      { column: "id", direction: "asc", present: true },
    ],
    unique: true,
  };
  const grouped = view({
    sort: [{ column: "status", direction: "asc" }],
    groups: {
      by: [
        { kind: "value", column: "status" },
        { kind: "value", column: "product_id" },
      ],
      aggregates: [
        { name: "revenue", of: { kind: "column", function: "sum", column: "total" } },
        { name: "mean", of: { kind: "column", function: "avg", column: "total" } },
      ],
      sort: [{ by: { kind: "aggregate", name: "revenue" }, direction: "desc" }],
    },
    totals: [{ name: "revenue", of: { kind: "column", function: "sum", column: "total" } }],
  });
  const build = (
    window: Parameters<typeof windowQuery>[0]["window"],
    place: Place | null = null,
  ) => {
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: grouped,
      order,
      window,
      place,
      exactTimes: false,
    });
    expect(built).not.toBeNull();
    if (built === null) throw new Error("No window.");
    expect(resolve(built.query, sources).diagnostics).toEqual([]);
    return built;
  };

  it("lists the question's columns in the reading's order, from a place, past its equal rows and the skip", () => {
    const place: Place = { values: ["paid", 40], types: ["string", "integer"], equal: 1 };
    const built = build({ part: "rows", parent: [], after: null, skip: 30, limit: 50 }, place);
    expect(built.offset).toBe(31);
    expect(built.keys).toEqual(order.keys);
    expect(built.query.source).toEqual({ type: "question", questionId: VIEW_SOURCE });
    const stage = built.query.stages[0];
    expect(stage?.fields).toEqual(columns.map((column) => col(column.name)));
    expect(stage?.filters).toHaveLength(1);
  });

  it("lists a group's rows under the values of the groups above it", () => {
    const built = build({ part: "rows", parent: ["paid", null], after: null, skip: 0, limit: 50 });
    expect(built.query.stages[0]?.filters).toEqual([
      call("=", [col("status"), lit("paid")]),
      call("is-null", [col("product_id")]),
    ]);
  });

  it("lists a level of groups, with how many rows and groups each holds above the last level", () => {
    const top = build({ part: "groups", parent: [], after: null, skip: 0, limit: 50 });
    expect(top.query.stages).toHaveLength(3);
    expect(top.keys).toEqual([
      { column: "revenue", direction: "desc" },
      { column: "__group", direction: "asc" },
    ]);
    expect(top.query.stages.at(-1)?.fields).toEqual(
      ["__group", "__rows", "__children", "revenue", "mean"].map((name) => col(name)),
    );
    const last = build({ part: "groups", parent: ["paid"], after: null, skip: 0, limit: 50 });
    expect(last.query.stages).toHaveLength(2);
    expect(last.query.stages.at(-1)?.fields).toEqual(
      ["__group", "__rows", "revenue", "mean"].map((name) => col(name)),
    );
  });

  it("totals every row", () => {
    const totals = build({ part: "totals" });
    expect(totals.query.stages[0]?.aggregations?.map((each) => each.name)).toEqual([
      "__rows",
      "revenue",
    ]);
  });

  it("is not built from a place whose values are not of their types", () => {
    expect(
      windowQuery({
        datasourceId: DATASOURCE,
        columns,
        view: grouped,
        order,
        window: { part: "rows", parent: [], after: null, skip: 0, limit: 5 },
        place: { values: ["paid", "forty"], types: ["string", "integer"], equal: 1 },
        exactTimes: false,
      }),
    ).toBeNull();
  });

  it("reads each time it is sorted by as the engine holds it, in a column the page is not sent", () => {
    const byTime: ReadingOrder = {
      keys: [
        { column: "created_at", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    };
    const subject = {
      datasourceId: DATASOURCE,
      columns,
      view: view(),
      order: byTime,
      window: { part: "rows" as const, parent: [], after: null, skip: 0, limit: 5 },
      place: null,
      exactTimes: true,
    };
    const built = windowQuery(subject);
    if (built === null) throw new Error("No window.");
    expect(built.exact).toBe(true);
    expect(built.placeColumns).toEqual(["__place0", "id"]);
    expect(built.hidden).toEqual(["__place0"]);
    const stage = built.query.stages[0];
    expect(stage?.custom).toEqual([
      { name: "__place0", expr: call(PLACE_TEXT, [col("created_at")]) },
    ]);
    expect(stage?.fields?.at(-1)).toEqual({ type: "custom", name: "__place0" });
    expect(resolve(built.query, sources).diagnostics.map((each) => each.code)).toContain(
      "unknown-function",
    );
    expect(resolve(built.query, sources, windowResolveOptions()).diagnostics).toEqual([]);

    const place: Place = {
      values: ["2026-01-01 00:00:00.000200+00", 3],
      types: ["datetime", "integer"],
      equal: 1,
      exact: true,
    };
    const after = windowQuery({ ...subject, place });
    if (after === null) throw new Error("No window.");
    expect(after.offset).toBe(1);
    expect(resolve(after.query, sources, windowResolveOptions()).diagnostics).toEqual([]);
    // A place of the other kind does not go on in this reading.
    expect(windowQuery({ ...subject, exactTimes: false, place })).toBeNull();
  });
});
