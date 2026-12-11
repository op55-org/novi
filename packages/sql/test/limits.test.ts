import type { Expr, QueryColumn, StructuredQuery } from "@novi/core";
import { call, col, custom, exprSchema, isNoviError, lit, metadataFrom } from "@novi/core";
import { type ResolvedQuery, resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clickhouse,
  compile,
  MAX_QUESTION_READS,
  MAX_STATEMENT_SIZE,
  type NestedQuestion,
  postgres,
  tryCompile,
} from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";
import { compileFor, everywhere, runOn } from "./harness.ts";

/**
 * R7: nothing a question holds makes the compiler do unbounded work. Custom
 * columns built on each other are computed once each; whatever else grows is
 * refused, in milliseconds and before memory is spent.
 */

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
});
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

/** A chain of custom columns, each adding the one before to itself. */
const doubling = (steps: number) =>
  Array.from({ length: steps }, (_, step) => ({
    name: `c${step}`,
    expr: step === 0 ? col("total") : call("+", [custom(`c${step - 1}`), custom(`c${step - 1}`)]),
  }));

/** A question's SQL on PostgreSQL. */
const onPostgres = (query: StructuredQuery): string =>
  compile(resolve(query, metadataFrom(relations("postgres"))), postgres, {
    reportTimeZone: "UTC",
    weekStart: 1,
  }).request.text;

/** Milliseconds `work` takes, and the heap it leaves grown, in megabytes. */
function measure<T>(work: () => T): { result: T; ms: number; heapMb: number } {
  const heapBefore = process.memoryUsage().heapUsed;
  const started = performance.now();
  const result = work();
  return {
    result,
    ms: performance.now() - started,
    heapMb: (process.memoryUsage().heapUsed - heapBefore) / 1e6,
  };
}

describe("custom columns built on each other", () => {
  it("compute each once, so a 30-step chain compiles to a small statement and runs", async () => {
    const query = (engine: Parameters<typeof tableQuery>[0]) =>
      tableQuery(engine, "orders", {
        custom: doubling(30),
        filters: [call("=", [col("id"), lit(1)])],
        fields: [custom("c29")],
      });
    const metadata = metadataFrom(relations("postgres"));
    const { result, ms } = measure(() =>
      compile(resolve(query("postgres"), metadata), postgres, {
        reportTimeZone: "UTC",
        weekStart: 1,
      }),
    );
    expect(ms).toBeLessThan(500);
    // Linear: about a hundred characters per step.
    expect(result.request.text.length).toBeLessThan(10_000);
    // Each level is a subquery the planner may not merge back, or it would
    // copy each definition into its uses and double its work at each level.
    expect(result.request.text.match(/OFFSET 0\)/g)).toHaveLength(30);
    // Order 1's total is 10.5. The stage lists its other custom columns after its fields.
    // A stand-in's planner is not the engine's, so it shows nothing here.
    const started = performance.now();
    const rows = await everywhere(
      engines.filter((engine) => !engine.standIn),
      query,
    );
    expect(performance.now() - started).toBeLessThan(2000);
    expect(rows.map((row) => row[0])).toEqual([10.5 * 2 ** 29]);
  });

  it("compute filters, groupings, and summaries over a chain the same as inlined", async () => {
    const rows = await everywhere(engines, (engine) =>
      tableQuery(engine, "orders", {
        custom: [
          ...doubling(6),
          { name: "big", expr: call(">", [custom("c5"), lit(500)]) },
          { name: "label", expr: call("case", [custom("big"), lit("big"), lit("small")]) },
        ],
        filters: [call("not-null", [custom("c5")]), custom("big")],
        breakouts: [{ name: "label", expr: custom("label") }],
        aggregations: [{ name: "sum", expr: call("sum", [custom("c5")]) }],
      }),
    );
    // Totals over 500 / 32 = 15.625: 20, 100, and 42.
    expect(rows).toEqual([["big", (20 + 100 + 42) * 32]]);
  });

  it("compute a limited question's chain for the rows its limit keeps", async () => {
    const chained = (engine: Parameters<typeof tableQuery>[0]) =>
      tableQuery(engine, "orders", {
        custom: doubling(4),
        filters: [call("not-null", [col("total")])],
        fields: [col("id"), custom("c3")],
        limit: 3,
      });
    const plain = (engine: Parameters<typeof tableQuery>[0]) =>
      tableQuery(engine, "orders", {
        custom: [{ name: "eight", expr: call("*", [col("total"), lit(8)]) }],
        filters: [call("not-null", [col("total")])],
        fields: [col("id"), custom("eight")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      });
    // The first select keeps the three rows, any three (the question has no
    // sort), in the order the table is read in for nothing where it has one
    // (PostgreSQL's key); the selects after it compute their levels for those rows.
    const text = onPostgres(chained("postgres"));
    expect(text.slice(text.indexOf('FROM "public"."orders"'))).toMatch(
      /^FROM "public"\."orders" AS t0\nWHERE [^\n]*\nORDER BY t0\."id" ASC\nLIMIT 3\)/,
    );
    // Each engine's rows hold the chain computed for them: eight times each total.
    // The stage lists its other custom columns after its fields.
    const eights = new Map(
      (await everywhere(engines, plain)).map((row) => [row[0], row[1]] as const),
    );
    const holdsEights = (rows: unknown[][], length: number, engine: string) => {
      expect(rows, engine).toHaveLength(length);
      for (const [id, value] of rows) expect(value, engine).toBe(eights.get(id as never));
    };
    for (const [engine, rows] of await runOn(engines, chained)) holdsEights(rows, 3, engine);
    // A filter on a custom column keeps the limit for the stage's own select.
    const filtered = (engine: Parameters<typeof tableQuery>[0]) =>
      tableQuery(engine, "orders", {
        custom: doubling(4),
        filters: [call(">", [custom("c3"), lit(100)])],
        fields: [col("id"), custom("c3")],
        limit: 2,
      });
    expect(onPostgres(filtered("postgres"))).not.toMatch(/LIMIT 2\)/);
    for (const [engine, rows] of await runOn(engines, filtered)) {
      holdsEights(rows, 2, engine);
      for (const [, value] of rows) expect(value as number, engine).toBeGreaterThan(100);
    }
  });
});

describe("the statement budget", () => {
  it("computes once a part a dialect writes twice, so a row's expression grows linearly", () => {
    // PostgreSQL's square root tests its argument before computing it: it writes it twice.
    let expr: Expr = col("total");
    for (let level = 0; level < 60; level++) expr = call("sqrt", [expr]);
    const resolved = resolve(
      tableQuery("postgres", "orders", {
        fields: [col("id")],
        filters: [call(">", [expr, lit(0)])],
      }),
      metadataFrom(relations("postgres")),
    );
    expect(resolved.diagnostics).toEqual([]);
    const { result, ms, heapMb } = measure(() =>
      tryCompile(resolved, postgres, { reportTimeZone: "UTC", weekStart: 1 }),
    );
    expect(ms).toBeLessThan(1000);
    expect(heapMb).toBeLessThan(8);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.request.text.length).toBeLessThan(100_000);
  });

  it("computes an aggregate once, and what is built on it once for each group, linearly", () => {
    // Each square root tests its argument before computing it: over the
    // groups, each level is computed once in a select of its own.
    let expr: Expr = call("sum", [col("total")]);
    for (let level = 0; level < 60; level++) expr = call("sqrt", [expr]);
    const resolved = resolve(
      tableQuery("postgres", "orders", { aggregations: [{ name: "root", expr }] }),
      metadataFrom(relations("postgres")),
    );
    expect(resolved.diagnostics).toEqual([]);
    const { result, ms, heapMb } = measure(() =>
      tryCompile(resolved, postgres, { reportTimeZone: "UTC", weekStart: 1 }),
    );
    expect(ms).toBeLessThan(1000);
    expect(heapMb).toBeLessThan(8);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.request.text.length).toBeLessThan(100_000);
      expect(result.request.text.match(/SUM\(/g)?.length).toBe(1);
    }
  });

  it("refuses an expression whose SQL would double at every level, in milliseconds", () => {
    // A condition is never computed before the step; a list holding the
    // missing value repeats its subject, so each level doubles.
    let expr: Expr = call("=", [col("total"), lit(1)]);
    for (let level = 0; level < 60; level++) expr = call("in", [expr, lit(true), lit(null)]);
    const resolved = resolve(
      tableQuery("postgres", "orders", { fields: [col("id")], filters: [expr] }),
      metadataFrom(relations("postgres")),
    );
    expect(resolved.diagnostics).toEqual([]);
    const { result, ms, heapMb } = measure(() =>
      tryCompile(resolved, postgres, { reportTimeZone: "UTC", weekStart: 1 }),
    );
    expect(ms).toBeLessThan(1000);
    expect(heapMb).toBeLessThan(8);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.diagnostics.map((d) => d.code)).toEqual(["too-large"]);
      expect(result.diagnostics[0]?.message).toMatch(/too large to run.*Simplify it/);
    }
    try {
      compile(resolved, postgres, { reportTimeZone: "UTC", weekStart: 1 });
      expect.unreachable();
    } catch (error) {
      expect(isNoviError(error) && error.code).toBe("invalid-query");
    }
  });

  it("refuses a list of values past the budget", () => {
    const values = Array.from({ length: 2000 }, () => lit("x".repeat(2500)));
    const resolved = resolve(
      tableQuery("postgres", "orders", {
        fields: [col("id")],
        filters: [call("in", [col("status"), ...values])],
      }),
      metadataFrom(relations("postgres")),
    );
    const result = tryCompile(resolved, postgres, { reportTimeZone: "UTC", weekStart: 1 });
    // 2000 values of 2,500 characters are 5 MB, past MAX_STATEMENT_SIZE.
    expect(2000 * 2500).toBeGreaterThan(MAX_STATEMENT_SIZE);
    expect(result.ok ? [] : result.diagnostics.map((d) => d.code)).toEqual(["too-large"]);
  });

  it("refuses a wide tree of saved questions, in milliseconds", () => {
    // Question k reads question k - 1 three times: as its source and in two joins.
    const levels = 6;
    const base = tableQuery("postgres", "orders", { fields: [col("id"), col("total")] });
    const columns = (resolved: ResolvedQuery): QueryColumn[] =>
      (resolved.stages.at(-1)?.outputs ?? []).map((output) => output.column);
    const questions: Record<string, NestedQuestion> = {};
    const described: Record<string, { name: string; columns: QueryColumn[] }> = {};
    let previous = resolve(base, metadataFrom(relations("postgres")));
    questions.q0 = { type: "structured", resolved: previous };
    described.q0 = { name: "Q0", columns: columns(previous) };
    for (let level = 1; level <= levels; level++) {
      const below = `q${level - 1}`;
      const join = (alias: string) => ({
        alias,
        source: { type: "question" as const, questionId: below },
        strategy: "left" as const,
        on: call("=", [col("id"), col("id", { join: alias })]),
      });
      const query = {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "question", questionId: below },
        stages: [{ joins: [join("a"), join("b")], fields: [col("id"), col("total")] }],
      } as unknown as StructuredQuery;
      previous = resolve(query, metadataFrom(relations("postgres"), described));
      expect(previous.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      questions[`q${level}`] = { type: "structured", resolved: previous };
      described[`q${level}`] = { name: `Q${level}`, columns: columns(previous) };
    }
    // 3^6 reads of the base question, far past the limit.
    expect(3 ** levels).toBeGreaterThan(MAX_QUESTION_READS);
    const { result, ms } = measure(() =>
      tryCompile(previous, postgres, { reportTimeZone: "UTC", weekStart: 1, questions }),
    );
    expect(ms).toBeLessThan(500);
    expect(result.ok ? [] : [...new Set(result.diagnostics.map((d) => d.code))]).toEqual([
      "too-large",
    ]);
  });
});

describe("bound values and moved times", () => {
  const NY = { reportTimeZone: "America/New_York", sourceTimeZone: "America/New_York" };

  /** `created_at` moved `steps` times, by a day and an hour in turn. */
  const moved = (steps: number): Expr => {
    let expr: Expr = col("created_at");
    for (let step = 0; step < steps; step++) {
      expr = call("time-add", [expr, lit(1)], { unit: step % 2 === 0 ? "day" : "hour" });
    }
    return expr;
  };
  const chain = (steps: number) => (engine: Parameters<typeof tableQuery>[0]) =>
    tableQuery(engine, "orders", {
      custom: [{ name: "moved", expr: moved(steps) }],
      filters: [call("=", [col("id"), lit(1)])],
      fields: [custom("moved")],
    });

  /**
   * The most moves of a chain an engine computes: each move reads the one
   * before several times, so where the planner merges the subqueries the
   * moves are computed in (`Dialect.mergesSubqueries`), each level copies
   * the one before into each use, and past three the statement is refused.
   */
  const most = (engine: Engine) => (engine.dialect.mergesSubqueries === true ? 3 : 10);

  it("grows a chain of moved times by a step each, in text and in values, on every engine", async () => {
    for (const engine of engines) {
      const size = (steps: number) => {
        const { request } = compileFor(engine, chain(steps)(engine.id), NY);
        return { text: request.text.length, values: request.params.length };
      };
      if (most(engine) < 10) continue;
      const [one, five, ten] = [size(1), size(5), size(10)];
      // Linear: the last five steps add about what the four before them did.
      for (const measure of ["text", "values"] as const) {
        const growth = { engine: engine.name, measure, late: ten[measure] - five[measure] };
        expect(growth).toEqual({
          ...growth,
          late: expect.toBeOneOf(
            Array.from({ length: Math.ceil(2 * (five[measure] - one[measure])) + 1 }, (_, n) => n),
          ),
        });
      }
    }
    const early = await everywhere(engines, chain(2), NY);
    for (const engine of engines) {
      const steps = most(engine);
      const late = (await runOn([engine], chain(steps), NY)).get(engine.name);
      // Order 1 was made at 2026-01-05 09:00 New York: past the first two
      // moves, a day for each odd move and an hour for each even one.
      const days = Math.ceil((steps - 2) / 2);
      const hours = Math.floor((steps - 2) / 2);
      expect({
        engine: engine.name,
        moved: Number(late?.[0]?.[0]) - Number(early[0]?.[0]),
      }).toEqual({
        engine: engine.name,
        moved: (days * 24 + hours) * 3_600_000,
      });
    }
  });

  it("refuses a chain of moved times past what the engine's planner computes, in the person's words", () => {
    for (const engine of engines) {
      const steps = most(engine) + 1;
      const resolved = resolve(chain(steps)(engine.id), metadataFrom(relations(engine.id)));
      const result = tryCompile(resolved, engine.dialect, { weekStart: 1, ...NY });
      expect({
        engine: engine.name,
        refused: result.ok ? [] : result.diagnostics.map((d) => d.message),
      }).toEqual({
        engine: engine.name,
        refused:
          steps > 10
            ? []
            : [
                `This question's formulas build on each other too deeply for ${engine.dialect.displayName} to compute. Use fewer steps in one formula, or compute part of it in a custom column of a step before.`,
              ],
      });
    }
  });

  it("sends a value bound more than once as one, where the engine numbers its parameters", () => {
    for (const engine of engines) {
      const { request } = compileFor(engine, chain(most(engine))(engine.id), NY);
      const sent = request.params.map((value, index) => `${request.kinds[index]}:${String(value)}`);
      // The zone, the amounts, and the order's id: each sent once.
      expect({ engine: engine.name, repeated: sent.length - new Set(sent).size }).toEqual({
        engine: engine.name,
        repeated: engine.dialect.namesParams === true ? 0 : expect.any(Number),
      });
    }
  });

  it("answers a list of 1,001 values and a missing one on every engine, ClickHouse's bound as one list", async () => {
    // Orders 1 to 8 against the choices 3 to 1003.
    const list =
      (fn: "in" | "not-in", missing: boolean) => (engine: Parameters<typeof tableQuery>[0]) =>
        tableQuery(engine, "orders", {
          filters: [
            call(fn, [
              col("id"),
              ...Array.from({ length: 1001 }, (_, index) => lit(index + 3)),
              ...(missing ? [lit(null)] : []),
            ]),
          ],
          aggregations: [{ name: "count", expr: call("count", []) }],
        });
    expect(await everywhere(engines, list("in", false))).toEqual([[6]]);
    expect(await everywhere(engines, list("not-in", false))).toEqual([[2]]);
    // `id` is never missing, so a missing choice changes nothing: Novi's rule
    // (R5), not SQL's `IN`, under which `not-in` would then match no row.
    expect(await everywhere(engines, list("in", true))).toEqual([[6]]);
    expect(await everywhere(engines, list("not-in", true))).toEqual([[2]]);
    const engine = engines.find((each) => each.id === "clickhouse");
    if (engine !== undefined) {
      const { request } = compileFor(engine, list("in", true)("clickhouse"));
      expect(request.kinds.filter((kind) => kind === "list")).toHaveLength(1);
      expect(request.params.length).toBeLessThan(5);
    }
  });

  it("keeps quotes, backslashes, and line breaks of text choices bound as one list", async () => {
    const choices = ["it's", "back\\slash", "two\nlines", "tab\there", "plain"];
    const rows = await everywhere(engines, (engine) =>
      tableQuery(engine, "orders", {
        custom: [
          {
            name: "label",
            expr: call("case", [
              call("=", [col("id"), lit(1)]),
              lit(choices[0] as string),
              call("=", [col("id"), lit(2)]),
              lit(choices[1] as string),
              call("=", [col("id"), lit(3)]),
              lit(choices[2] as string),
              call("=", [col("id"), lit(4)]),
              lit(choices[3] as string),
              lit("other"),
            ]),
          },
        ],
        filters: [call("in", [custom("label"), ...choices.map((choice) => lit(choice))])],
        fields: [col("id")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      }),
    );
    expect(rows).toEqual(choices.slice(0, 4).map((choice, index) => [index + 1, choice]));
  });

  it("refuses a list longer than ClickHouse takes in one value, before sending, in the person's words", () => {
    const long = "x".repeat(200);
    const query = tableQuery("clickhouse", "orders", {
      filters: [
        call("in", [
          col("status"),
          ...Array.from({ length: 1000 }, (_, index) => lit(`${long}${index}`)),
        ]),
      ],
      fields: [col("id")],
    });
    const resolved = resolve(query, metadataFrom(relations("clickhouse")));
    const result = tryCompile(resolved, clickhouse, { reportTimeZone: "UTC", weekStart: 1 });
    expect(result.ok ? [] : result.diagnostics.map((d) => d.message)).toEqual([
      "This question compares a value with 1000 choices, more than ClickHouse takes in one list (128 KiB of text). Use fewer choices, or shorter ones.",
    ]);
  });
});

describe("expression depth", () => {
  it("refuses an expression nested past 64 levels when it is parsed", () => {
    const nest = (depth: number): unknown => {
      let expr: unknown = { type: "literal", value: 1 };
      for (let level = 0; level < depth; level++) {
        expr = { type: "call", fn: "abs", args: [expr] };
      }
      return expr;
    };
    expect(exprSchema.safeParse(nest(60)).success).toBe(true);
    for (const depth of [70, 200_000]) {
      const { result, ms } = measure(() => exprSchema.safeParse(nest(depth)));
      expect(result.success).toBe(false);
      expect(ms).toBeLessThan(1000);
      expect(result.error?.issues[0]?.message).toBe(
        "This expression nests more than 64 levels deep. Split it into custom columns.",
      );
    }
  });
});
