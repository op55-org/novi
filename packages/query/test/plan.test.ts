import type {
  BaseType,
  Expr,
  Join,
  Query,
  QueryColumn,
  QuestionInfo,
  RelationInfo,
  Stage,
  StructuredQuery,
  TextDeparture,
} from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  combinedQuestions,
  drills,
  functionSupport,
  isCombined,
  listingQuery,
  outputColumns,
  type PlanGraph,
  type PlannedInput,
  type PlanOptions,
  type PlanQuestion,
  plan,
  type QueryPlan,
  requiredMetadata,
  resolve,
  sentence,
  tablesToRead,
} from "../src/index.ts";
import {
  column,
  DATASOURCE,
  metadata,
  orders,
  people,
  products,
  sampleQuestions,
  vendors,
} from "./fixtures.ts";

const SHOP = DATASOURCE;
const MARKETING = "0193a000-0000-7000-8000-000000000002";
const WAREHOUSE = "0193a000-0000-7000-8000-000000000003";

const campaigns: RelationInfo = {
  schema: "ads",
  name: "campaigns",
  displayName: "Campaigns",
  columns: [
    column("id", "integer", { primaryKey: true, semanticType: "key" }),
    column("name", "string"),
    column("budget", "decimal"),
    column("started_at", "datetime"),
    column("region", "string"),
  ],
};
const stock: RelationInfo = {
  schema: null,
  name: "stock",
  displayName: "Stock",
  columns: [column("product_id", "integer", { primaryKey: true }), column("count", "integer")],
};

const TABLES: Readonly<Record<string, readonly RelationInfo[]>> = {
  [SHOP]: [orders, products, vendors, people],
  [MARKETING]: [campaigns],
  [WAREHOUSE]: [stock],
};
const NAMES: Readonly<Record<string, string>> = {
  [SHOP]: "Shop",
  [MARKETING]: "Marketing",
  [WAREHOUSE]: "Warehouse",
};

interface Saved {
  datasourceId: string;
  name: string;
  query: StructuredQuery;
}

/** Data sources with their tables, and saved questions resolved in the order given. */
function world(saved: Readonly<Record<string, Saved>> = {}) {
  const infos: Record<string, QuestionInfo> = {};
  const questions = new Map<string, PlanQuestion>();
  const provider = (own: string) =>
    metadataFrom(
      TABLES[own] ?? [],
      infos,
      Object.fromEntries(
        Object.entries(TABLES)
          .filter(([id]) => id !== own)
          .map(([id, tables]) => [id, { name: NAMES[id] ?? id, tables }]),
      ),
    );
  for (const [id, question] of Object.entries(saved)) {
    const resolved = resolve(question.query, provider(question.datasourceId));
    expect(errorsOf(resolved.diagnostics), id).toEqual([]);
    questions.set(id, { datasourceId: question.datasourceId, name: question.name, resolved });
    infos[id] = {
      name: question.name,
      columns: outputColumns(resolved),
      datasourceId: question.datasourceId,
      combined: isCombined({ datasourceId: question.datasourceId, root: resolved, questions }),
    };
  }
  // What is told of the questions as they are saved is what is planned of them, in every world.
  const told = combinedQuestions(
    new Map(Object.entries(saved).map(([id, question]) => [id, question.query])),
  );
  for (const [id, info] of Object.entries(infos)) expect(told.has(id), id).toBe(info.combined);
  const graph = (root: StructuredQuery): PlanGraph => {
    const resolved = resolve(root, provider(root.datasourceId));
    expect(errorsOf(resolved.diagnostics)).toEqual([]);
    return { datasourceId: root.datasourceId, root: resolved, questions };
  };
  return { provider, graph, infos, questions };
}

const errorsOf = (diagnostics: readonly { severity: string; message: string }[]) =>
  diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

const NONE: PlanOptions = {
  departures: () => new Set<TextDeparture>(),
  combining: new Set<TextDeparture>(),
};

function combined(result: QueryPlan) {
  if (result.kind !== "combined") throw new Error("expected a combined plan");
  return result;
}

const query = (
  datasourceId: string,
  source: StructuredQuery["source"],
  ...stages: Stage[]
): StructuredQuery => ({ type: "structured", version: 1, datasourceId, source, stages });

const ordersTable = { type: "table", schema: "public", table: "orders" } as const;
const campaignsOf = (strategy: Join["strategy"] = "left"): Join => ({
  alias: "c",
  strategy,
  source: { type: "table", datasourceId: MARKETING, schema: "ads", table: "campaigns" },
  on: call("=", [col("user_id"), col("id", { join: "c" })]),
});

/**
 * The rest resolved over its inputs as the server reads them: each input's
 * answer as its query describes it at its source, its position after its
 * columns, and each combined saved question by its columns.
 */
function resolveRest(
  result: Extract<QueryPlan, { kind: "combined" }>,
  w: ReturnType<typeof world>,
) {
  const infos: Record<string, QuestionInfo> = {};
  for (const input of result.inputs) {
    const resolved = resolve(input.query, w.provider(input.datasourceId));
    expect(errorsOf(resolved.diagnostics), input.id).toEqual([]);
    const columns: QueryColumn[] = outputColumns(resolved);
    if (input.position !== null) {
      columns.push({
        name: input.position,
        displayName: "Position",
        baseType: "integer",
        kind: "raw",
        role: "dimension",
      });
    }
    infos[input.id] = { name: input.name, columns };
  }
  for (const id of result.questions.keys()) {
    const info = w.infos[id];
    if (info) infos[id] = { name: info.name, columns: info.columns };
  }
  const provider = metadataFrom([], infos);
  for (const [id, rest] of result.questions) {
    expect(errorsOf(resolve(rest, provider).diagnostics), id).toEqual([]);
  }
  const rest = resolve(result.rest, provider);
  expect(errorsOf(rest.diagnostics)).toEqual([]);
  return rest;
}

/** Names of the outputs of a resolved query's last stage. */
const outputNames = (resolved: ReturnType<typeof resolve>) =>
  resolved.stages.at(-1)?.outputs.map((output) => output.name);

describe("plan", () => {
  it("runs every question of one data source as it is", () => {
    for (const sample of sampleQuestions) {
      const root = resolve(sample.query, metadata);
      const graph = { datasourceId: SHOP, root, questions: new Map() };
      expect([sample.name, plan(graph, NONE)]).toEqual([sample.name, { kind: "one-source" }]);
    }
  });

  it("splits two tables of two data sources into an input each and the rest", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      filters: [
        call("=", [col("status"), lit("Paid")]),
        call(">", [col("budget", { join: "c" }), lit(100)]),
      ],
      breakouts: [{ name: "c__name", expr: col("name", { join: "c" }) }],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => [input.id, input.datasourceId, input.name])).toEqual([
      ["input:1", SHOP, "Orders"],
      ["input:2", MARKETING, "Campaigns"],
    ]);
    // The first input's filter moves (only a left join follows); the joined
    // one's stays (under a left join, a campaign it drops keeps its order).
    expect(result.inputs[0]?.query).toEqual(
      query(SHOP, ordersTable, {
        filters: [call("=", [col("status"), lit("Paid")])],
        fields: [col("user_id"), col("total")],
      }),
    );
    expect(result.inputs[1]?.query).toEqual(
      query(
        MARKETING,
        { type: "table", schema: "ads", table: "campaigns" },
        { fields: [col("id"), col("name"), col("budget")] },
      ),
    );
    expect(result.rest.source).toEqual({ type: "question", questionId: "input:1" });
    expect(result.rest.stages[0]?.joins?.[0]?.source).toEqual({
      type: "question",
      questionId: "input:2",
    });
    expect(result.rest.stages[0]?.filters).toEqual([
      call(">", [col("budget", { join: "c" }), lit(100)]),
    ]);
    const rest = resolveRest(result, w);
    expect(outputNames(rest)).toEqual(outputNames(w.graph(root).root));
  });

  it("keeps the question's own joins before the first of another data source in the first input", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [
        {
          alias: "p",
          strategy: "inner",
          source: { type: "table", schema: "public", table: "products" },
          on: call("=", [col("product_id"), col("id", { join: "p" })]),
        },
        campaignsOf("inner"),
      ],
      filters: [call("=", [col("category", { join: "p" }), lit("Gadgets")])],
    });
    const result = combined(plan(w.graph(root), NONE));
    const first = result.inputs[0]?.query;
    expect(first?.stages[0]?.joins?.map((join) => join.alias)).toEqual(["p"]);
    expect(first?.stages[0]?.filters).toEqual([
      call("=", [col("category", { join: "p" }), lit("Gadgets")]),
    ]);
    // The rest reads the product's columns by their names in the answer.
    expect(result.rest.stages[0]?.fields).toContainEqual(col("p__category"));
    const rest = resolveRest(result, w);
    expect(outputNames(rest)).toEqual(outputNames(w.graph(root).root));
  });

  it("reads a column through foreign keys in the first input, by its name in the answer", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      breakouts: [{ name: "category", expr: col("category", { via: ["product_id"] }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs[0]?.query.stages[0]?.fields).toEqual([
      col("user_id"),
      col("category", { via: ["product_id"] }),
    ]);
    expect(result.rest.stages[0]?.breakouts?.[0]?.expr).toEqual(col("product_id__category"));
    resolveRest(result, w);
  });

  it("reads a saved question of another data source as an input of its own", () => {
    const w = world({
      big: {
        datasourceId: MARKETING,
        name: "Big campaigns",
        query: query(
          MARKETING,
          { type: "table", schema: "ads", table: "campaigns" },
          { filters: [call(">", [col("budget"), lit(1000)])], fields: [col("id"), col("name")] },
        ),
      },
    });
    const root = query(SHOP, ordersTable, {
      joins: [
        {
          alias: "b",
          strategy: "inner",
          source: { type: "question", questionId: "big" },
          on: call("=", [col("user_id"), col("id", { join: "b" })]),
        },
      ],
      filters: [call("=", [col("name", { join: "b" }), lit("Spring")])],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs[1]).toMatchObject({
      datasourceId: MARKETING,
      name: "Big campaigns",
      query: query(
        MARKETING,
        { type: "question", questionId: "big" },
        { filters: [call("=", [col("name"), lit("Spring")])], fields: [col("id"), col("name")] },
      ),
    });
    expect(result.rest.stages[0]?.filters).toBeUndefined();
    resolveRest(result, w);
  });

  it("plans three data sources", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [
        campaignsOf("left"),
        {
          alias: "s",
          strategy: "inner",
          source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "stock" },
          on: call("=", [col("product_id"), col("product_id", { join: "s" })]),
        },
      ],
      aggregations: [{ name: "count", expr: call("sum", [col("count", { join: "s" })]) }],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => input.datasourceId)).toEqual([SHOP, MARKETING, WAREHOUSE]);
    expect(result.inputs[2]?.query.stages[0]?.fields).toEqual([col("product_id"), col("count")]);
    resolveRest(result, w);
  });

  it("reads a combined question whole where a question of one data source is built on it", () => {
    const w = world({
      both: {
        datasourceId: SHOP,
        name: "Orders with campaigns",
        query: query(SHOP, ordersTable, {
          joins: [campaignsOf("left")],
          breakouts: [{ name: "c__region", expr: col("region", { join: "c" }) }],
          aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
        }),
      },
    });
    const root = query(
      SHOP,
      { type: "question", questionId: "both" },
      { filters: [call(">", [col("sum_total"), lit(10)])] },
    );
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => input.datasourceId)).toEqual([SHOP, MARKETING]);
    expect(result.rest.source).toEqual({ type: "question", questionId: "both" });
    expect([...result.questions.keys()]).toEqual(["both"]);
    expect(result.questions.get("both")?.source).toEqual({
      type: "question",
      questionId: "input:1",
    });
    resolveRest(result, w);
  });

  it("starts the first input from a saved question of one data source the question is built on", () => {
    const w = world({
      paid: {
        datasourceId: SHOP,
        name: "Paid orders",
        query: query(SHOP, ordersTable, { filters: [call("=", [col("status"), lit("Paid")])] }),
      },
    });
    const root = query(
      SHOP,
      { type: "question", questionId: "paid" },
      { joins: [campaignsOf("inner")], fields: [col("total"), col("name", { join: "c" })] },
    );
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs[0]?.query.source).toEqual({ type: "question", questionId: "paid" });
    expect(result.questions.size).toBe(0);
    resolveRest(result, w);
  });

  it("plans a chain of combined questions to the depth limit", () => {
    const saved: Record<string, Saved> = {
      q1: {
        datasourceId: SHOP,
        name: "Level 1",
        query: query(SHOP, ordersTable, {
          joins: [campaignsOf("inner")],
          fields: [col("id"), col("total"), col("name", { join: "c" })],
        }),
      },
    };
    for (let level = 2; level <= 8; level++) {
      saved[`q${level}`] = {
        datasourceId: SHOP,
        name: `Level ${level}`,
        query: query(SHOP, { type: "question", questionId: `q${level - 1}` }, {}),
      };
    }
    const w = world(saved);
    const result = combined(
      plan(w.graph(query(SHOP, { type: "question", questionId: "q8" }, {})), NONE),
    );
    expect(result.inputs).toHaveLength(2);
    expect([...result.questions.keys()].sort()).toEqual(
      ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8"].sort(),
    );
    resolveRest(result, w);
  });

  it("reads a saved question of another data source that is itself combined through its inputs", () => {
    const w = world({
      marketingMix: {
        datasourceId: MARKETING,
        name: "Campaign stock",
        query: query(
          MARKETING,
          { type: "table", schema: "ads", table: "campaigns" },
          {
            joins: [
              {
                alias: "s",
                strategy: "left",
                source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "stock" },
                on: call("=", [col("id"), col("product_id", { join: "s" })]),
              },
            ],
            fields: [col("id"), col("count", { join: "s" })],
          },
        ),
      },
    });
    const root = query(SHOP, ordersTable, {
      joins: [
        {
          alias: "m",
          strategy: "left",
          source: { type: "question", questionId: "marketingMix" },
          on: call("=", [col("user_id"), col("id", { join: "m" })]),
        },
      ],
      fields: [col("id"), col("s__count", { join: "m" })],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => input.datasourceId)).toEqual([SHOP, MARKETING, WAREHOUSE]);
    expect(result.rest.stages[0]?.joins?.[0]?.source).toEqual({
      type: "question",
      questionId: "marketingMix",
    });
    resolveRest(result, w);
  });

  it("makes one input of two that are the same query", () => {
    const w = world();
    const second: Join = {
      ...campaignsOf("left"),
      alias: "d",
      on: call("=", [col("product_id"), col("id", { join: "d" })]),
    };
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left"), second],
      fields: [col("id"), col("id", { join: "c" }), col("id", { join: "d" })],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs).toHaveLength(2);
    expect(result.rest.stages[0]?.joins?.map((join) => join.source)).toEqual([
      { type: "question", questionId: "input:2" },
      { type: "question", questionId: "input:2" },
    ]);
  });
});

/**
 * Rows of two tables, and a join and a filter evaluated as SQL does, so
 * each rule is shown on data: where a filter moves, moving it answers
 * alike; where it does not, there are rows on which moving it would not.
 */
describe("which saved questions are combined", () => {
  const ofQuestion = (questionId: string): StructuredQuery["source"] => ({
    type: "question",
    questionId,
  });
  /** A join of a saved question on the count of rows each has. */
  const joining = (questionId: string): Join => ({
    alias: "j",
    strategy: "left",
    source: { type: "question", questionId },
    on: call("=", [col("n"), col("n", { join: "j" })]),
  });
  const counted: Stage = { aggregations: [{ name: "n", expr: call("count", []) }] };
  const campaignsTable = { type: "table", schema: "ads", table: "campaigns" } as const;
  const saved: Record<string, Saved> = {
    shop: { datasourceId: SHOP, name: "Shop", query: query(SHOP, ordersTable, counted) },
    onShop: { datasourceId: SHOP, name: "On it", query: query(SHOP, ofQuestion("shop"), counted) },
    ads: {
      datasourceId: MARKETING,
      name: "Ads",
      query: query(MARKETING, campaignsTable, counted),
    },
    joined: {
      datasourceId: SHOP,
      name: "Joined",
      query: query(SHOP, ordersTable, { joins: [campaignsOf()], ...counted }),
    },
    onJoined: {
      datasourceId: SHOP,
      name: "On the joined one",
      query: query(SHOP, ofQuestion("joined"), counted),
    },
    onThat: {
      datasourceId: SHOP,
      name: "On that one",
      query: query(SHOP, ofQuestion("onJoined"), counted),
    },
    joinsAds: {
      datasourceId: SHOP,
      name: "Joins another source's question",
      query: query(SHOP, ofQuestion("shop"), {}, { joins: [joining("ads")] }),
    },
    joinsThat: {
      datasourceId: SHOP,
      name: "Joins one that is combined below",
      query: query(SHOP, ofQuestion("shop"), { joins: [joining("onThat")] }),
    },
    joinsShop: {
      datasourceId: SHOP,
      name: "Joins its own source's question",
      query: query(SHOP, ofQuestion("shop"), { joins: [joining("onShop")] }),
    },
  };
  const COMBINED = ["joined", "onJoined", "onThat", "joinsAds", "joinsThat"];

  it("is told of them as saved, through questions built on each other, in any order", () => {
    // `world` holds that planning answers the same of each once resolved.
    world(saved);
    const queries = Object.entries(saved).map(([id, each]) => [id, each.query] as const);
    expect([...combinedQuestions(new Map(queries))]).toEqual(COMBINED);
    expect([...combinedQuestions(new Map(queries.toReversed()))]).toEqual(COMBINED.toReversed());
  });

  it("is never of one written in SQL, and is told of questions built on each other in a circle", () => {
    const circle = new Map<string, Query>([
      ["a", query(SHOP, ofQuestion("b"), counted)],
      ["b", query(SHOP, ofQuestion("a"), counted)],
      [
        "sql",
        { type: "native", version: 1, datasourceId: SHOP, language: "sql", text: "", tags: [] },
      ],
      ["on-sql", query(SHOP, ofQuestion("sql"), counted)],
    ]);
    expect([...combinedQuestions(circle)]).toEqual([]);
  });
});

describe("which filters move", () => {
  type Row = Record<string, string | number | null>;
  const left: Row[] = [
    { user_id: 1, status: "Paid" },
    { user_id: 2, status: "Open" },
    { user_id: 9, status: "Paid" },
  ];
  const right: Row[] = [
    { id: 1, region: "North" },
    { id: 2, region: "South" },
    { id: 7, region: "North" },
  ];
  type Side = "left" | "right";
  const matches = (a: Row | null, b: Row | null) => a !== null && b !== null && a.user_id === b.id;
  function joined(a: Row[], b: Row[], strategy: Join["strategy"]): [Row | null, Row | null][] {
    const out: [Row | null, Row | null][] = [];
    for (const x of a) {
      const found = b.filter((y) => matches(x, y));
      for (const y of found) out.push([x, y]);
      if (found.length === 0 && (strategy === "left" || strategy === "full")) out.push([x, null]);
    }
    if (strategy === "right" || strategy === "full") {
      for (const y of b) if (!a.some((x) => matches(x, y))) out.push([null, y]);
    }
    return out;
  }
  const filters: Record<Side, { expr: Expr; test: (row: Row | null) => boolean }> = {
    left: { expr: call("=", [col("status"), lit("Paid")]), test: (row) => row?.status === "Paid" },
    right: {
      expr: call("=", [col("region", { join: "c" }), lit("North")]),
      test: (row) => row?.region === "North",
    },
  };
  const answer = (strategy: Join["strategy"], side: Side, moved: boolean) => {
    const filter = filters[side];
    const a = moved && side === "left" ? left.filter(filter.test) : left;
    const b = moved && side === "right" ? right.filter(filter.test) : right;
    const rows = joined(a, b, strategy);
    const kept = moved ? rows : rows.filter(([x, y]) => filter.test(side === "left" ? x : y));
    return JSON.stringify(kept.map(([x, y]) => [x?.user_id ?? null, y?.id ?? null]).sort());
  };
  const strategies: Join["strategy"][] = ["inner", "left", "right", "full"];

  for (const strategy of strategies) {
    for (const side of ["left", "right"] as const) {
      it(`under a ${strategy} join, a filter of the ${side === "left" ? "first" : "joined"} input`, () => {
        const w = world();
        const root = query(SHOP, ordersTable, {
          joins: [campaignsOf(strategy)],
          filters: [filters[side].expr],
          fields: [col("user_id"), col("id", { join: "c" })],
        });
        const result = combined(plan(w.graph(root), NONE));
        const input = result.inputs[side === "left" ? 0 : 1];
        const moved = (input?.query.stages.at(-1)?.filters ?? []).length > 0;
        const rule =
          side === "left"
            ? strategy === "inner" || strategy === "left"
            : strategy === "inner" || strategy === "right";
        expect(moved).toBe(rule);
        expect(result.rest.stages[0]?.filters?.length ?? 0).toBe(moved ? 0 : 1);
        const same = answer(strategy, side, true) === answer(strategy, side, false);
        // Moved only where it answers alike; where it is not, the rows show why.
        if (moved) expect(same).toBe(true);
        else expect(same).toBe(false);
      });
    }
  }

  it("keeps a filter of a joined input that a later right or full join could fill", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [
        campaignsOf("inner"),
        {
          alias: "s",
          strategy: "full",
          source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "stock" },
          on: call("=", [col("product_id"), col("product_id", { join: "s" })]),
        },
      ],
      filters: [filters.right.expr, filters.left.expr],
      fields: [col("id"), col("id", { join: "c" })],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => input.query.stages.at(-1)?.filters)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(result.rest.stages[0]?.filters).toHaveLength(2);
  });

  it("keeps a filter of two inputs, a custom column, or one input's columns beside a constant alone", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("inner")],
      custom: [{ name: "doubled", expr: call("*", [col("total"), lit(2)]) }],
      filters: [
        call("=", [col("status"), col("region", { join: "c" })]),
        call(">", [{ type: "custom", name: "doubled" }, lit(5)]),
      ],
      fields: [col("id")],
    });
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs.map((input) => input.query.stages.at(-1)?.filters)).toEqual([
      undefined,
      undefined,
    ]);
    expect(result.rest.stages[0]?.filters).toHaveLength(2);
    resolveRest(result, w);
  });

  it("moves a filter only where its engine and the combining engine judge text alike", () => {
    const w = world();
    const cases: [string, Expr, TextDeparture][] = [
      ["order of text", call("<", [col("name", { join: "c" }), lit("M")]), "text-order"],
      ["equal text", call("=", [col("name", { join: "c" }), lit("Spring ")]), "text-equality"],
      ["lower case", call("=", [call("lower", [col("name", { join: "c" })]), lit("x")]), "case"],
      ["a match ignoring case", call("contains", [col("name", { join: "c" }), lit("spr")]), "case"],
    ];
    for (const [name, filter, departure] of cases) {
      const root = query(SHOP, ordersTable, {
        joins: [campaignsOf("inner")],
        filters: [filter],
        fields: [col("id")],
      });
      const movedWith = (options: typeof NONE) =>
        (combined(plan(w.graph(root), options)).inputs[1]?.query.stages[0]?.filters ?? []).length;
      const departs = new Set<TextDeparture>([departure]);
      expect([name, movedWith(NONE)]).toEqual([name, 1]);
      expect([
        name,
        movedWith({
          ...NONE,
          departures: (id: string) => (id === MARKETING ? departs : new Set<TextDeparture>()),
        }),
      ]).toEqual([name, 0]);
      expect([name, movedWith({ ...NONE, combining: departs })]).toEqual([name, 0]);
      // Another engine's departure does not keep it.
      expect([
        name,
        movedWith({
          ...NONE,
          departures: (id: string) => (id === SHOP ? departs : new Set<TextDeparture>()),
        }),
      ]).toEqual([name, 1]);
    }
    // A match with case reads no case table.
    const withCase = query(SHOP, ordersTable, {
      joins: [campaignsOf("inner")],
      filters: [
        call("contains", [col("name", { join: "c" }), lit("Spr")], { caseSensitive: true }),
      ],
      fields: [col("id")],
    });
    const caseOnly = { ...NONE, combining: new Set<TextDeparture>(["case"]) };
    expect(
      combined(plan(w.graph(withCase), caseOnly)).inputs[1]?.query.stages[0]?.filters,
    ).toHaveLength(1);
  });

  it("moves a filter only where the input's engine runs its functions", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("inner")],
      filters: [call(">", [call("length", [col("name", { join: "c" })]), lit(3)])],
      fields: [col("id")],
    });
    const supports = (id: string) => (id === MARKETING ? new Set(["=", ">", "<"]) : undefined);
    const result = combined(plan(w.graph(root), { ...NONE, supports }));
    expect(result.inputs[1]?.query.stages[0]?.filters).toBeUndefined();
    expect(combined(plan(w.graph(root), NONE)).inputs[1]?.query.stages[0]?.filters).toHaveLength(1);
    // Nor where it runs them, but not of the type here.
    const moved = (withheld: BaseType) =>
      combined(
        plan(w.graph(root), {
          ...NONE,
          supports: () => functionSupport([">", "length"], { ">": [withheld] }),
        }),
      ).inputs[1]?.query.stages[0]?.filters;
    expect(moved("integer")).toBeUndefined();
    expect(moved("float")).toHaveLength(1);
  });
});

describe("order", () => {
  const sorted: Stage = {
    orderBy: [{ by: col("total"), direction: "desc" }],
    limit: 10,
  };
  const joinedAfter = (extra: Stage = {}): Stage => ({
    joins: [campaignsOf("left")],
    fields: [col("id"), col("total"), col("name", { join: "c" })],
    ...extra,
  });

  it("carries each row's position where a step that neither groups nor sorts follows a sorted one", () => {
    const w = world();
    const root = query(SHOP, ordersTable, sorted, joinedAfter());
    const result = combined(plan(w.graph(root), NONE));
    expect(result.inputs[0]?.position).toBe("position");
    expect(result.rest.stages[0]?.orderBy).toEqual([{ by: col("position"), direction: "asc" }]);
    const rest = resolveRest(result, w);
    expect(rest.stages[0]?.someRows).toBe(false);
    expect(outputNames(rest)).toEqual(["id", "total", "c__name"]);
  });

  it("carries none where the question promises no order", () => {
    const w = world();
    for (const root of [
      query(SHOP, ordersTable, joinedAfter()),
      query(SHOP, ordersTable, {}, joinedAfter()),
      query(
        SHOP,
        ordersTable,
        sorted,
        joinedAfter({ orderBy: [{ by: col("id"), direction: "asc" }] }),
      ),
      query(SHOP, ordersTable, sorted, {
        joins: [campaignsOf("left")],
        aggregations: [{ name: "count", expr: call("count", []) }],
      }),
    ]) {
      const result = combined(plan(w.graph(root), NONE));
      expect(result.inputs[0]?.position).toBeNull();
    }
  });
});

describe("how the rest uses each column", () => {
  const usesOf = (stage: Stage) => {
    const w = world();
    const root = query(SHOP, ordersTable, { joins: [campaignsOf("inner")], ...stage });
    return combined(plan(w.graph(root), NONE)).inputs.map((input: PlannedInput) =>
      Object.fromEntries(input.uses),
    );
  };

  it("requests checks only for stored comparisons, leaving projected fields alone", () => {
    const w = world();
    const keys = (join: Join) =>
      combined(
        plan(
          w.graph(
            query(SHOP, ordersTable, {
              joins: [join],
              fields: [col("created_at"), col("started_at", { join: "c" })],
            }),
          ),
          NONE,
        ),
      ).inputs.map((i) => [...i.keys]);
    expect(keys(campaignsOf())).toEqual([["user_id"], ["id"]]);
    expect(
      keys({ ...campaignsOf(), on: call(">", [col("user_id"), col("id", { join: "c" })]) }),
    ).toEqual([[], []]);
  });
  it("says what each use needs of a time", () => {
    // The join's keys are compared with each other: every digit counts.
    const keys = [{ user_id: "exact" }, { id: "exact" }];
    expect(usesOf({ fields: [col("created_at"), col("started_at", { join: "c" })] })).toEqual(keys);
    expect(
      usesOf({
        breakouts: [
          { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
          { name: "c__started_at", expr: col("started_at", { join: "c" }) },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      }),
    ).toEqual([
      { ...keys[0], created_at: "floored" },
      { ...keys[1], started_at: "exact" },
    ]);
    expect(
      usesOf({
        filters: [
          call("or", [
            call(">", [col("created_at"), lit("2026-01-01T00:00:00Z", "datetime")]),
            call("=", [col("status"), lit("Paid")]),
          ]),
          // Both filters read one input alone under an inner join, and move into it.
          call("not-null", [col("started_at", { join: "c" })]),
        ],
        aggregations: [{ name: "latest", expr: call("max", [col("created_at")]) }],
      }),
    ).toEqual([{ ...keys[0], created_at: "floored" }, keys[1]]);
    expect(
      usesOf({
        filters: [call(">", [col("created_at"), col("started_at", { join: "c" })])],
        fields: [col("id")],
      }),
    ).toEqual([
      { ...keys[0], created_at: "exact" },
      { ...keys[1], started_at: "exact" },
    ]);
  });

  it("follows a column through later steps and through the least or greatest of it", () => {
    const w = world();
    const root = query(
      SHOP,
      ordersTable,
      {
        joins: [campaignsOf("inner")],
        breakouts: [{ name: "c__region", expr: col("region", { join: "c" }) }],
        aggregations: [{ name: "first", expr: call("min", [col("started_at", { join: "c" })]) }],
      },
      { orderBy: [{ by: col("first"), direction: "asc" }] },
    );
    const uses = combined(plan(w.graph(root), NONE)).inputs.map((input) =>
      Object.fromEntries(input.uses),
    );
    expect(uses[1]).toEqual({ id: "exact", region: "exact", started_at: "exact" });
  });
});

describe("resolving joins of another data source", () => {
  it("names the other data source in the sentence", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const words = sentence(root, w.provider(SHOP))
      .map((part) => part.text)
      .join(" ");
    expect(words).toContain("Campaigns from Marketing");
  });

  it("reads another data source's table as missing where the provider does not offer it", () => {
    const root = query(SHOP, ordersTable, { joins: [campaignsOf("left")] });
    const own = metadataFrom(TABLES[SHOP] ?? []);
    expect(resolve(root, own).diagnostics.map((d) => d.code)).toContain("unknown-table");
    // A table of the same name in the question's own source is not it.
    const lookalike = metadataFrom([...(TABLES[SHOP] ?? []), campaigns]);
    expect(resolve(root, lookalike).diagnostics.map((d) => d.code)).toContain("unknown-table");
  });

  it("refuses a question that starts from a saved question of another data source", () => {
    const w = world({
      big: {
        datasourceId: MARKETING,
        name: "Big campaigns",
        query: query(MARKETING, { type: "table", schema: "ads", table: "campaigns" }, {}),
      },
    });
    const root = query(SHOP, { type: "question", questionId: "big" }, {});
    expect(resolve(root, w.provider(SHOP)).diagnostics.map((d) => d.code)).toContain(
      "invalid-clause",
    );
  });

  it("checks what runs where data sources are combined against the combining engine's functions", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      custom: [{ name: "n", expr: call("length", [col("name", { join: "c" })]) }],
    });
    const codes = (supports: string[], combines: string[]) =>
      resolve(root, w.provider(SHOP), {
        supports: new Set(supports),
        combines: new Set(combines),
      }).diagnostics.map((d) => d.code);
    expect(codes(["="], ["=", "length"])).not.toContain("unsupported-function");
    expect(codes(["=", "length"], ["="])).toContain("unsupported-function");
  });

  it("lists the tables of other data sources it reads", () => {
    const root = query(SHOP, ordersTable, {
      joins: [
        campaignsOf("left"),
        {
          alias: "s",
          strategy: "inner",
          source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "stock" },
          on: call("=", [col("product_id"), col("product_id", { join: "s" })]),
        },
      ],
    });
    expect(requiredMetadata(root)).toEqual({
      tables: [{ schema: "public", table: "orders" }],
      questions: [],
      sources: [
        { datasourceId: MARKETING, tables: [{ schema: "ads", table: "campaigns" }] },
        { datasourceId: WAREHOUSE, tables: [{ schema: null, table: "stock" }] },
      ],
    });
    const named = tablesToRead(root, metadataFrom([]), () => false);
    expect(named).toContainEqual({ datasourceId: MARKETING, schema: "ads", table: "campaigns" });
    expect(named).toContainEqual({ datasourceId: WAREHOUSE, schema: null, table: "stock" });
  });

  it("warns that a join repeats rows from the other data source's own key", () => {
    const w = world();
    const onKey = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    const offKey = query(SHOP, ordersTable, {
      joins: [
        { ...campaignsOf("left"), on: call("=", [col("status"), col("region", { join: "c" })]) },
      ],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    const warned = (root: StructuredQuery) =>
      resolve(root, w.provider(SHOP)).diagnostics.some((d) => d.code === "join-repeats-rows");
    expect(warned(onKey)).toBe(false);
    expect(warned(offKey)).toBe(true);
  });

  it("offers drills of a combined question that each plan", () => {
    const w = world();
    const root = query(SHOP, ordersTable, {
      joins: [campaignsOf("left")],
      breakouts: [{ name: "c__region", expr: col("region", { join: "c" }) }],
      aggregations: [{ name: "sum_total", expr: call("sum", [col("total")]) }],
    });
    const offered = drills(
      root,
      [
        { column: "c__region", value: "North" },
        { column: "sum_total", value: 10 },
      ],
      w.provider(SHOP),
    );
    expect(offered.length).toBeGreaterThan(0);
    for (const drill of offered) {
      for (const next of [drill.query, ...(drill.options ?? []).map((each) => each.query)]) {
        if (next === undefined) continue;
        const result = plan(w.graph(next), NONE);
        expect([drill.label, result.kind]).toEqual([drill.label, "combined"]);
        resolveRest(combined(result), w);
      }
    }
  });
});

describe("a filter's choices", () => {
  const productsOf = {
    alias: "p",
    strategy: "inner",
    source: { type: "table", schema: "public", table: "products" },
    on: call("=", [col("product_id"), col("id", { join: "p" })]),
  } as const satisfies Join;
  const region = col("region", { join: "c" });
  const listing = (column: Expr & { type: "column" | "custom" }, ...filters: Expr[]) => ({
    name: "value",
    column,
    filters: [call("not-null", [column]), ...filters],
    limit: 101,
  });
  /** Plans a listing of the question's last step, its column resolved there. */
  const planListing = (
    w: ReturnType<typeof world>,
    root: StructuredQuery,
    listed: ReturnType<typeof listing>,
  ) => {
    const resolved = w.graph(listingQuery(root, listed)).root;
    const breakout = resolved.stages.at(-1)?.breakouts[0]?.expr;
    if (breakout === undefined) throw new Error("expected the listed column");
    return combined(plan(w.graph(root), NONE, { ...listed, resolved: breakout }));
  };
  // Summarized by the campaign's region, over orders of gadgets joined with their products.
  const card = (strategy: Join["strategy"] = "left") =>
    query(SHOP, ordersTable, {
      joins: [productsOf, campaignsOf(strategy)],
      filters: [call("=", [col("category", { join: "p" }), lit("Gadgets")])],
      breakouts: [{ name: "c__region", expr: region }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });

  it("lists a question of one data source from its last step, with its joins and filters", () => {
    const root = query(SHOP, ordersTable, {
      joins: [productsOf],
      filters: [call("=", [col("status"), lit("Paid")])],
      fields: [col("id")],
      orderBy: [{ by: col("id"), direction: "asc" }],
    });
    const category = col("category", { join: "p" });
    expect(listingQuery(root, listing(category)).stages).toEqual([
      {
        joins: [productsOf],
        filters: [call("=", [col("status"), lit("Paid")]), call("not-null", [category])],
        breakouts: [{ name: "value", expr: category }],
        limit: 101,
      },
    ]);
    expect(plan(world().graph(root), NONE).kind).toBe("one-source");
  });

  it("reads the statements the question itself reads, and lists in the rest", () => {
    const w = world();
    const whole = combined(plan(w.graph(card()), NONE));
    const search = call("contains", [region, lit("north")]);
    const listed = planListing(w, card(), listing(region, search));
    expect(listed.inputs.map((input) => input.query)).toEqual(
      whole.inputs.map((input) => input.query),
    );
    // The listing's own conditions stay where data sources are combined, even where they could move.
    expect(listed.rest.stages).toEqual([
      {
        joins: [
          {
            ...campaignsOf("left"),
            source: { type: "question", questionId: "input:2" },
          },
        ],
        filters: [call("not-null", [region]), search],
        breakouts: [{ name: "value", expr: region }],
        limit: 101,
      },
    ]);
    const rest = resolveRest(listed, w);
    expect(outputNames(rest)).toEqual(["value"]);
    expect(listed.inputs[1]?.uses.get("region")).toBe("exact");
  });

  it("adds the listed column to the one input that holds it where the question does not read it", () => {
    const w = world();
    const whole = combined(plan(w.graph(card("inner")), NONE));
    const title = col("title", { join: "p" });
    const listed = planListing(w, card("inner"), listing(title));
    expect(listed.inputs[1]?.query).toEqual(whole.inputs[1]?.query);
    expect(listed.inputs[0]?.query.stages.at(-1)?.fields).toEqual([
      ...(whole.inputs[0]?.query.stages.at(-1)?.fields ?? []),
      title,
    ]);
    expect(listed.rest.stages.at(-1)?.breakouts).toEqual([
      { name: "value", expr: col("p__title") },
    ]);
    resolveRest(listed, w);
    const budget = col("budget", { join: "c" });
    const byBudget = planListing(w, card("inner"), listing(budget));
    expect(byBudget.inputs[0]?.query).toEqual(whole.inputs[0]?.query);
    expect(byBudget.inputs[1]?.query.stages[0]?.fields).toEqual([
      col("id"),
      col("budget"),
      col("region"),
    ]);
  });

  it("ends the rest at the step listed, reading no input of a later step", () => {
    const w = world();
    const stock = {
      alias: "s",
      strategy: "left",
      source: { type: "table", datasourceId: WAREHOUSE, schema: null, table: "stock" },
      on: call("=", [col("id"), col("product_id", { join: "s" })]),
    } as const satisfies Join;
    const later = query(
      SHOP,
      ordersTable,
      { joins: [campaignsOf("left")], fields: [col("id"), region] },
      { joins: [stock], breakouts: [{ name: "c__region", expr: col("c__region") }] },
    );
    const cut: StructuredQuery = { ...later, stages: later.stages.slice(0, 1) };
    const whole = combined(plan(w.graph(later), NONE));
    const listed = planListing(w, cut, listing(region));
    expect(listed.inputs.map((input) => input.query)).toEqual(
      whole.inputs.slice(0, 2).map((input) => input.query),
    );
    expect(listed.rest.stages).toHaveLength(1);
    resolveRest(listed, w);
  });
});
