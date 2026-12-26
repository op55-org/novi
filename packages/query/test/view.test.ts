import type { Expr, QueryColumn, StructuredQuery, TableView } from "@novi/core";
import { call, col, lit, metadataFrom, TABLE_VIEW_VERSION } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  GROUP_VALUE,
  isViewRefusal,
  orderedRowsQuery,
  outputColumns,
  PLACE_BYTES,
  PLACE_BYTES_COMPARE,
  PLACE_BYTES_TEXT,
  PLACE_COMPARE,
  PLACE_MISSING,
  PLACE_TEXT,
  type Place,
  placeAfter,
  placeCondition,
  placeStands,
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

/**
 * An engine whose text compares by its bytes, which gives times back exactly,
 * and which reads no table in an order for nothing.
 */
const ENGINE: ViewEngine = { freeOrder: () => [], textBytes: "own", exactTimes: true };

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
    const free: ViewEngine = { ...ENGINE, freeOrder: () => ["id"] };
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
    const loose: ViewEngine = { ...ENGINE, textBytes: null };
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

  it("breaks ties in text by its bytes, after however it is sorted, where the engine compares text by a collation", () => {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: QUESTION },
      stages: [{}],
    };
    const collated: ViewEngine = { ...ENGINE, textBytes: "written" };
    expect(
      orderOf(query, view({ sort: [{ column: "sum_total", direction: "desc" }] }), collated),
    ).toEqual({
      keys: [
        { column: "sum_total", direction: "desc" },
        { column: "category", direction: "asc", bytes: true },
      ],
      unique: false,
    });
    // A person's sort of text is the database's; its bytes come right after it.
    expect(
      orderOf(query, view({ sort: [{ column: "category", direction: "desc" }] }), collated),
    ).toEqual({
      keys: [
        { column: "category", direction: "desc" },
        { column: "category", direction: "desc", bytes: true },
        { column: "sum_total", direction: "asc" },
      ],
      unique: false,
    });
  });

  it("tells text before a time apart by its bytes where a place stops at the time, or refuses where it cannot", () => {
    const sorted = view({
      sort: [
        { column: "status", direction: "asc" },
        { column: "created_at", direction: "desc" },
      ],
    });
    const cut: ViewEngine = { ...ENGINE, exactTimes: false, textBytes: "written" };
    expect(orderOf(ordersQuery(), sorted, cut)).toEqual({
      keys: [
        { column: "status", direction: "asc" },
        { column: "status", direction: "asc", bytes: true },
        { column: "created_at", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    });
    expect(codeOf(orderOf(ordersQuery(), sorted, { ...cut, textBytes: null }))).toBe("unsortable");
    // Where times are held exactly, or text is its bytes, the key alone tells rows apart.
    for (const engine of [
      { ...cut, exactTimes: true },
      { ...cut, textBytes: "own" as const },
    ])
      expect(orderOf(ordersQuery(), sorted, engine)).toEqual({
        keys: [
          { column: "status", direction: "asc" },
          { column: "created_at", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ],
        unique: true,
      });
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
  it("stand where a window ends at the place it was read from past rows that are not", () => {
    const before: Place = { values: [1, "a"], types: ["integer", "string"], equal: 1 };
    const types = ["integer", "string"] as const;
    // The database found "A" alike "a", and listed it between: no order can.
    expect(
      placeStands(
        [
          [1, "A"],
          [1, "a"],
        ],
        [...types],
        before,
      ),
    ).toBe(true);
    // On through rows alike the place, or past it: a reading moves on.
    expect(placeStands([[1, "a"]], [...types], before)).toBe(false);
    expect(
      placeStands(
        [
          [1, "a"],
          [2, "b"],
        ],
        [...types],
        before,
      ),
    ).toBe(false);
    expect(placeStands([[1, "a"]], [...types], null)).toBe(false);
  });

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
    const unheld = call(PLACE_MISSING, [col("at")]);
    expect(
      placeCondition(
        [
          { column: "at", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ],
        place,
      ),
    ).toEqual(OR(OR(compare("<"), unheld), AND(compare("="), call(">=", [col("id"), lit(3)]))));
    // Missing as the order sorts it: a time that is there and shows blank has a place of its own.
    const past = { ...place, values: [null, 3] };
    expect(
      placeCondition(
        [
          { column: "at", direction: "asc" },
          { column: "id", direction: "asc", present: true },
        ],
        past,
      ),
    ).toEqual(AND(unheld, call(">=", [col("id"), lit(3)])));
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
      engine: { textBytes: "own", exactTimes: false },
    });
    expect(built).not.toBeNull();
    if (built === null || isViewRefusal(built)) throw new Error("No window.");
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

  it("lists every row of the question in the reading's order, its columns and nothing else, for a download", () => {
    const byBytes: ReadingOrder = {
      keys: [
        { column: "status", direction: "desc", bytes: true },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    };
    const query = orderedRowsQuery({ datasourceId: DATASOURCE, columns, order: byBytes });
    expect(query.source).toEqual({ type: "question", questionId: VIEW_SOURCE });
    expect(query.stages).toEqual([
      {
        fields: columns.map((column) => col(column.name)),
        orderBy: [
          { by: call(PLACE_BYTES, [col("status")]), direction: "desc" },
          { by: col("id"), direction: "asc" },
        ],
      },
    ]);
    expect(resolve(query, sources, windowResolveOptions()).diagnostics).toEqual([]);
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
        engine: { textBytes: "own", exactTimes: false },
      }),
    ).toBeNull();
  });

  it("orders text by its bytes where a key says so, compares a place so, and holds the text the engine compares where it reads other text", () => {
    const byBytes: ReadingOrder = {
      keys: [
        { column: "status", direction: "asc" },
        { column: "status", direction: "asc", bytes: true },
        { column: "id", direction: "asc" },
      ],
      unique: false,
    };
    const subject = {
      datasourceId: DATASOURCE,
      columns,
      view: view(),
      order: byBytes,
      window: { part: "rows" as const, parent: [], after: null, skip: 0, limit: 5 },
      place: { values: ["Paid", "Paid", 4], types: ["string", "string", "integer"], equal: 1 },
      engine: { textBytes: "written" as const, exactTimes: false },
    } satisfies Parameters<typeof windowQuery>[0];
    const built = windowQuery(subject);
    if (built === null || isViewRefusal(built)) throw new Error("No window.");
    const stage = built.query.stages[0];
    expect(stage?.orderBy?.[1]).toEqual({
      by: call(PLACE_BYTES, [col("status")]),
      direction: "asc",
    });
    expect(JSON.stringify(stage?.filters)).toContain(PLACE_BYTES_COMPARE);
    expect(built.placeColumns).toEqual(["status", "status", "id"]);
    expect(built.hidden).toEqual([]);
    expect(resolve(built.query, sources, windowResolveOptions()).diagnostics).toEqual([]);

    const read = windowQuery({ ...subject, engine: { textBytes: "read", exactTimes: false } });
    if (read === null || isViewRefusal(read)) throw new Error("No window.");
    expect(read.placeColumns).toEqual(["status", "__place1", "id"]);
    expect(read.hidden).toEqual(["__place1"]);
    expect(read.query.stages[0]?.custom).toEqual([
      { name: "__place1", expr: call(PLACE_BYTES_TEXT, [col("status")]) },
    ]);
  });

  it("refuses a level of groups sorted by text before a time where a place stops at the time and text is compared loosely", () => {
    const sortedGroups = view({
      groups: {
        by: [{ kind: "value", column: "product_id" }],
        aggregates: [
          { name: "first_status", of: { kind: "column", function: "min", column: "status" } },
          { name: "first", of: { kind: "column", function: "min", column: "created_at" } },
        ],
        sort: [
          { by: { kind: "aggregate", name: "first_status" }, direction: "asc" },
          { by: { kind: "aggregate", name: "first" }, direction: "asc" },
        ],
      },
    });
    const subject = {
      datasourceId: DATASOURCE,
      columns,
      view: sortedGroups,
      order,
      window: { part: "groups" as const, parent: [], after: null, skip: 0, limit: 5 },
      place: null,
      engine: { textBytes: null, exactTimes: false },
    } satisfies Parameters<typeof windowQuery>[0];
    expect(codeOf(windowQuery(subject))).toBe("unsortable");
    const told = windowQuery({ ...subject, engine: { textBytes: "written", exactTimes: false } });
    if (told === null || isViewRefusal(told)) throw new Error("No window.");
    expect(told.keys).toEqual([
      { column: "first_status", direction: "asc" },
      { column: "first_status", direction: "asc", bytes: true },
      { column: "first", direction: "asc" },
      { column: GROUP_VALUE, direction: "asc" },
    ]);
    // Held exactly, the place counts no ties to tell apart.
    expect(codeOf(windowQuery({ ...subject, engine: { textBytes: null, exactTimes: true } }))).toBe(
      "read",
    );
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
      engine: { textBytes: "own" as const, exactTimes: true },
    };
    const built = windowQuery(subject);
    if (built === null || isViewRefusal(built)) throw new Error("No window.");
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
    if (after === null || isViewRefusal(after)) throw new Error("No window.");
    expect(after.offset).toBe(1);
    expect(resolve(after.query, sources, windowResolveOptions()).diagnostics).toEqual([]);
    // A place of the other kind does not go on in this reading.
    expect(
      windowQuery({ ...subject, engine: { textBytes: "own", exactTimes: false }, place }),
    ).toBeNull();
  });
});

describe("the queries of a pivot", () => {
  const make = (): NonNullable<TableView["pivot"]> => ({
    by: [{ kind: "value", column: "down" }],
    across: { kind: "value", column: "across" },
    aggregates: [{ name: "amount", of: { kind: "column", function: "sum", column: "amount" } }],
    totals: { row: true, columns: true },
    sort: [],
    acrossOrder: "desc",
    maxKeys: 2,
  });
  const values = [
    ["integer", "9007199254740993"],
    ["decimal", "1.0000000000000001"],
    ["float", -0],
    ["date", -62167219200000],
    ["datetime", -123],
    ["boolean", true],
    ["string", "a "],
  ] as const;
  for (const [type, key] of values) {
    it(`counts, groups and sorts ${type} keys, including a missing key on both axes`, () => {
      const columns = [
        nativeColumn("down", type),
        nativeColumn("across", type),
        nativeColumn("amount", "integer"),
      ];
      const pivot = make();
      const page = { limit: 2, after: null, skip: 0 };
      const read = (window: Parameters<typeof windowQuery>[0]["window"]) => {
        expect(viewProblem(view({ pivot }), columns)).toBeNull();
        const built = windowQuery({
          datasourceId: DATASOURCE,
          columns,
          view: view({ pivot }),
          order: { keys: [], unique: true },
          window,
          place: null,
          engine: ENGINE,
        });
        if (!built || isViewRefusal(built)) throw new Error(JSON.stringify(built));
        const resolved = resolve(
          built.query,
          metadataFrom([], { [VIEW_SOURCE]: { name: "Question", columns } }),
          windowResolveOptions(),
        );
        expect(resolved.diagnostics).toEqual([]);
        return built;
      };
      const keys = [key, null];
      const across = read({ ...page, part: "across", keys: [] });
      expect(across.keys).toEqual([{ column: "__key", direction: "desc" }]);
      expect(across.query.stages[0]?.breakouts).toHaveLength(1);
      const totals = read({ part: "totals", keys });
      expect(totals.query.stages[0]?.aggregations?.map((a) => a.name)).toEqual([
        "__rows",
        "__across",
        "__records",
        "__n0",
        "__c0_0",
        "__n1",
        "__c1_0",
        "__t0",
      ]);
      pivot.sort = [
        { by: { kind: "cell", name: "amount", across: null }, direction: "desc" },
        { by: { kind: "total", name: "amount" }, direction: "asc" },
        { by: { kind: "grouping", column: "down" }, direction: "desc" },
      ];
      const body = read({ ...page, part: "pivot", keys });
      expect(body.keys.map((k) => [k.column, k.direction])).toEqual([
        ["__rank0", "asc"],
        ["__c1_0", "desc"],
        ["__t0", "asc"],
        ["__key", "desc"],
      ]);
      pivot.aggregates = Array.from({ length: 6 }, (_, i) => ({
        name: `m${i}`,
        of: { kind: "column", function: i === 0 ? "only" : "sum", column: "amount" },
      }));
      expect(viewProblem(view({ pivot }), columns)?.code).toBe("invalid");
      pivot.totals = { row: false, columns: false };
      pivot.sort = [];
      expect(read({ part: "totals", keys }).query.stages[0]?.aggregations).toHaveLength(3);
      expect(
        read({ ...page, part: "pivot", keys }).query.stages.find((s) => s.aggregations)
          ?.aggregations,
      ).toHaveLength(19);
    });
  }
  it("reads the one text of a cell by its bytes and one yes or no as 1 and 0", () => {
    const columns = [
      nativeColumn("down", "integer"),
      nativeColumn("across", "integer"),
      nativeColumn("word", "string"),
      nativeColumn("flag", "boolean"),
    ];
    const pivot: ReturnType<typeof make> = {
      ...make(),
      aggregates: [
        { name: "word", of: { kind: "column", function: "only", column: "word" } },
        { name: "flag", of: { kind: "column", function: "only", column: "flag" } },
      ],
      totals: { row: false, columns: false },
      sort: [
        { by: { kind: "cell", name: "word", across: 1 }, direction: "desc" },
        { by: { kind: "cell", name: "flag", across: 1 }, direction: "asc" },
      ],
    };
    const read = (engine: ViewEngine) =>
      windowQuery({
        datasourceId: DATASOURCE,
        columns,
        view: view({ pivot }),
        order: { keys: [], unique: true },
        window: { part: "pivot", keys: [1], limit: 2, after: null, skip: 0 },
        place: null,
        engine,
      });
    for (const textBytes of ["own", "written", "read"] as const) {
      const built = read({ ...ENGINE, textBytes });
      if (!built || isViewRefusal(built)) throw new Error(JSON.stringify(built));
      const resolved = resolve(
        built.query,
        metadataFrom([], { [VIEW_SOURCE]: { name: "Question", columns } }),
        windowResolveOptions(),
      );
      expect(resolved.diagnostics).toEqual([]);
      const types = new Map(outputColumns(resolved).map((c) => [c.name, c.baseType]));
      expect([types.get("__c0_0"), types.get("__c0_1")]).toEqual(["string", "boolean"]);
      // Several texts are told apart by their bytes: a collation can find them equal.
      const least = built.query.stages
        .flatMap((stage) => stage.aggregations ?? [])
        .find(({ name }) => name === "__lo0");
      const word = col("__v0");
      expect(least?.expr).toEqual(
        call("min", [textBytes === "own" ? word : call(PLACE_BYTES, [word])]),
      );
      // Only text a collation may order otherwise is put in the order of its bytes.
      const bytes = textBytes === "own" ? {} : { bytes: true };
      expect(built.keys).toEqual([
        { column: "__rank0", direction: "asc", present: true },
        { column: "__c0_0", direction: "desc", ...bytes },
        { column: "__rank2", direction: "asc", present: true },
        { column: "__c0_1", direction: "asc" },
        { column: "__key", direction: "asc" },
      ]);
    }
    // A database that cannot tell two texts apart cannot say a cell holds one.
    expect(codeOf(read({ ...ENGINE, textBytes: null }))).toBe("unsortable");
    pivot.aggregates = pivot.aggregates.slice(1);
    pivot.sort = [];
    expect(isViewRefusal(read({ ...ENGINE, textBytes: null }))).toBe(false);
  });
  it("writes each yes or no as 1 and 0 once, however many headings read it", () => {
    const flags = ["__flag0", "late"];
    const columns = [
      nativeColumn("down", "integer"),
      nativeColumn("across", "integer"),
      nativeColumn("price", "integer"),
      ...flags.map((name) => nativeColumn(name, "boolean")),
    ];
    const pivot: ReturnType<typeof make> = {
      ...make(),
      aggregates: [
        { name: "price", of: { kind: "column", function: "only", column: "price" } },
        ...flags.map((column) => ({
          name: column,
          of: { kind: "column" as const, function: "only" as const, column },
        })),
        // Read twice, and still written once.
        { name: "again", of: { kind: "column", function: "only", column: "late" } },
      ],
      totals: { row: false, columns: false },
      maxKeys: 3,
      sort: [{ by: { kind: "cell", name: "late", across: 99 }, direction: "asc" }],
    };
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: view({ pivot }),
      order: { keys: [], unique: true },
      window: { part: "pivot", keys: [1, 2, 3], limit: 2, after: null, skip: 0 },
      place: null,
      engine: ENGINE,
    });
    if (!built || isViewRefusal(built)) throw new Error(JSON.stringify(built));
    const [first, second] = built.query.stages;
    expect(first?.custom?.map(({ name }) => name)).toEqual(["__flag0_", "__flag1"]);
    // What the cells read besides goes on as it is.
    expect(first?.fields?.slice(0, 3)).toEqual([col("down"), col("across"), col("price")]);
    // Three headings and a sort by a fourth: ten cells of flags, each its column by name.
    const cells = JSON.stringify(second?.custom);
    expect(cells.split('"name":"__flag').length - 1).toBe(3 * 3 + 1);
    expect(JSON.stringify(built.query.stages).split(JSON.stringify(lit(false))).length - 1).toBe(2);
    const { diagnostics } = resolve(
      built.query,
      metadataFrom([], { [VIEW_SOURCE]: { name: "Question", columns } }),
      windowResolveOptions(),
    );
    expect(diagnostics).toEqual([]);
  });
  it("keeps the question's limit refusal, orders its groups even without a row order and refuses an unknown axis", () => {
    const pivot = make();
    const columns = [nativeColumn("payload", "unknown")];
    expect(
      readingOrder({ resolved: null, columns, unconditioned: true }, view({ pivot }), ENGINE),
    ).toEqual({ keys: [], unique: true });
    expect(codeOf(orderOf(ordersQuery({ limit: 20 }), view({ pivot })))).toBe("limited");
    expect(viewProblem(view({ pivot }), columns)?.code).toBe("invalid");
  });
});
