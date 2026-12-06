import type { Expr, QueryColumn, StructuredQuery } from "@novi/core";
import { call, col, custom, exprSchema, isNoviError, lit, metadataFrom } from "@novi/core";
import { type ResolvedQuery, resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  compile,
  MAX_QUESTION_READS,
  MAX_STATEMENT_SIZE,
  type NestedQuestion,
  postgres,
  tryCompile,
} from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, relations, tableQuery } from "./fixtures.ts";
import { everywhere } from "./harness.ts";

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

  it("refuses an expression whose SQL would double at every level, in milliseconds", () => {
    // Over an aggregate, nothing can be computed before the step: each level doubles.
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
